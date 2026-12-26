"""yue GPU agent: prepares the box, runs YuE2-Turbo, pulls cover jobs from
DynamoDB, publishes results to S3 and powers the instance off when idle.

Runs as root under systemd (yue-agent.service). Uses only system python3 +
python3-boto3 + python3-requests so it works before the ML venv exists.
"""
import difflib
import io
import json
import os
import shutil
from decimal import Decimal
import subprocess
import sys
import tarfile
import threading
import time
import traceback
import unicodedata
import urllib.parse
import uuid
import zipfile
from pathlib import Path

import boto3
import requests
from boto3.dynamodb.conditions import Key

REGION = os.environ["YUE_REGION"]
BUCKET = os.environ["YUE_BUCKET"]
TABLE = os.environ["YUE_TABLE"]
IDLE_MINUTES = int(os.environ.get("YUE_IDLE_MINUTES", "10"))
APP = Path("/opt/yue/app")
WORK = Path("/opt/yue/work")
TURBO = "http://127.0.0.1:8000"
ACE = "http://127.0.0.1:23765"     # ACE-Music V1 Flash (ace-serve.service, installed by setup-ace.sh)
ACE_INSTALLED = Path("/opt/yue/ace/.installed")
WORKER_ID = "__worker__"
MAX_PARALLEL = 2          # matches YUE2_AR_CONCURRENCY in turbo.env
MAX_ATTEMPTS = 2
TASKS = "tasks"           # owner of non-cover queue items (e.g. stem separation)
SEPARATOR = "/opt/yue/sep/.venv/bin/audio-separator"
SEPARATOR_MODELS = "/opt/yue/sep/models"
SEPARATOR_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"   # keep in sync with setup-separator.sh
SEPARATOR_TIMEOUT = 10 * 60   # a 3 min song takes ~3 min on the L4; anything far beyond that is stuck
TURBO_PYTHON = "/opt/yue/turbo/.venv/bin/python"
ASR_PYTHON = "/opt/yue/asr/.venv/bin/python"
ASR_TIMEOUT = 10 * 60         # well under a minute for a song on the GPU
TRANSCRIBE_TIMEOUT = 20 * 60  # a few minutes on the GPU; the CPU fallback is much slower
EXCLUSIVE = ("stems", "transcribe", "accompany")   # these stop YuE2 to have the GPU to themselves and run alone
MRT_PYTHON = "/opt/yue/mrt/.venv/bin/python"   # Magenta RealTime 3 (eşlik), installed by setup-magenta.sh
MRT_INSTALLED = Path("/opt/yue/mrt/.installed")
ACCOMPANY_TIMEOUT = 45 * 60   # up to 3 passes over a song; speed on the L4 not measured yet

table = boto3.resource("dynamodb", region_name=REGION).Table(TABLE)
s3 = boto3.client("s3", region_name=REGION)

BOOT_STARTED = time.monotonic()
state_lock = threading.Lock()
state = {"state": "booting", "message": "Açılıyor"}
active = {}               # job id -> thread
last_activity = time.time()
turbo_up = False          # YuE2 holds ~21 GB of the GPU; it is stopped while a separation runs
engine = None             # the song model on the GPU: "yue2", "ace" or None; one at a time (each fills the card)
stop_requested = False    # a finished cover asked for "stop the GPU when done" (waits for its stems and the queue)
STOP_GRACE = 30           # seconds of quiet before that stop, so a just-queued stems task shows up in the queue index


def log(*args):
    print(time.strftime("%H:%M:%S"), *args, flush=True)


def now():
    return int(time.time())


def touch():
    global last_activity
    last_activity = time.time()


def imds(path):
    token = requests.put("http://169.254.169.254/latest/api/token",
                         headers={"X-aws-ec2-metadata-token-ttl-seconds": "300"}, timeout=2).text
    return requests.get(f"http://169.254.169.254/latest/meta-data/{path}",
                        headers={"X-aws-ec2-metadata-token": token}, timeout=2).text


def set_state(name, message):
    with state_lock:
        state.update(state=name, message=message)
    log(f"[{name}] {message}")
    heartbeat()


def heartbeat():
    with state_lock:
        fields = dict(state)
    busy = bool(active) or fields["state"] in ("setup", "loading")
    if busy:
        touch()
    fields.update(heartbeat_at=now(), last_activity_at=int(last_activity), active_jobs=len(active),
                  ace_ready=ACE_INSTALLED.exists(), mrt_ready=MRT_INSTALLED.exists(), engine=engine or "none")
    try:
        fields["instance_type"] = imds("instance-type")
    except Exception:
        pass
    try:
        table.update_item(Key={"id": WORKER_ID},
                          UpdateExpression="SET " + ", ".join(f"#{k} = :{k}" for k in fields),
                          ExpressionAttributeNames={f"#{k}": k for k in fields},
                          ExpressionAttributeValues={f":{k}": v for k, v in fields.items()})
    except Exception as error:
        log("heartbeat failed:", error)


def heartbeat_loop():
    while True:
        heartbeat()
        time.sleep(15)


def update_job(job_id, **fields):
    fields["updated_at"] = now()
    table.update_item(Key={"id": job_id},
                      UpdateExpression="SET " + ", ".join(f"#{k} = :{k}" for k in fields),
                      ExpressionAttributeNames={f"#{k}": k for k in fields},
                      ExpressionAttributeValues={f":{k}": v for k, v in fields.items()})


def update_source(source_id, **fields):
    """Like update_job, but never brings back a source that was deleted meanwhile."""
    try:
        table.update_item(Key={"id": source_id}, ConditionExpression="attribute_exists(id)",
                          UpdateExpression="SET " + ", ".join(f"#{k} = :{k}" for k in fields),
                          ExpressionAttributeNames={f"#{k}": k for k in fields},
                          ExpressionAttributeValues={f":{k}": v for k, v in fields.items()})
        return True
    except table.meta.client.exceptions.ConditionalCheckFailedException:
        return False


# ------------------------------------------------------------------ setup

def run_setup():
    set_state("setup", "Sunucu hazırlanıyor")
    process = subprocess.Popen(["bash", str(APP / "worker/setup.sh")], stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, text=True)
    for line in process.stdout:
        line = line.rstrip()
        log("setup:", line)
        if line.startswith("::step::"):
            set_state("setup", line.removeprefix("::step::").strip())
    code = process.wait()
    if code == 100:
        set_state("setup", "Sürücü kuruldu, yeniden başlatılıyor")
        subprocess.run(["systemctl", "reboot"])
        time.sleep(600)
    if code != 0:
        raise RuntimeError(f"setup.sh failed with exit code {code}")


def turbo_headers():
    key = Path("/opt/yue/secret.env").read_text().strip().split("=", 1)[1]
    return {"Authorization": f"Bearer {key}"}


def start_turbo():
    global turbo_up, engine
    set_state("loading", "Model GPU'ya yükleniyor")
    subprocess.run(["systemctl", "stop", "ace-serve.service"])   # the other song model leaves the GPU
    engine = None
    subprocess.run(["systemctl", "restart", "yue2-serve.service"], check=True)
    started = time.monotonic()
    deadline = time.time() + 30 * 60
    while time.time() < deadline:
        try:
            response = requests.get(f"{TURBO}/health/ready", timeout=5)
            if response.status_code == 200:
                turbo_up = True
                engine = "yue2"
                log(f"model load {time.monotonic() - started:.0f}s")
                table.update_item(Key={"id": WORKER_ID}, UpdateExpression="SET load_seconds = :l",
                                  ExpressionAttributeValues={":l": int(time.monotonic() - started)})
                touch()
                return
            if response.json().get("status") == "failed":
                raise RuntimeError("YuE2-Turbo startup failed, see /var/log/yue2-serve.log")
        except requests.RequestException:
            pass
        if subprocess.run(["systemctl", "is-failed", "--quiet", "yue2-serve.service"]).returncode == 0:
            raise RuntimeError("yue2-serve.service crashed, see /var/log/yue2-serve.log")
        time.sleep(5)
    raise RuntimeError("YuE2-Turbo did not become ready in 30 minutes")


def start_ace():
    """ACE-Music on the GPU in place of YuE2 (each holds most of the 24 GB card)."""
    global turbo_up, engine
    if not ACE_INSTALLED.exists():
        raise RuntimeError("ACE-Music bu sunucuda kurulu değil (kurulum başarısız olmuş olabilir); "
                           "GPU'yu yeniden başlatıp tekrar deneyin ya da YuE2 ile üretin")
    set_state("loading", "ACE-Music GPU'ya yükleniyor")
    subprocess.run(["systemctl", "stop", "yue2-serve.service"])
    turbo_up, engine = False, None
    subprocess.run(["systemctl", "restart", "ace-serve.service"], check=True)
    started = time.monotonic()
    deadline = time.time() + 30 * 60
    while time.time() < deadline:
        try:
            info = requests.get(f"{ACE}/api/info", timeout=5).json()
            if info.get("readiness") == "ready":
                engine = "ace"
                log(f"ACE-Music load {time.monotonic() - started:.0f}s", info.get("lm_backend"), info.get("flash_precision"))
                touch()
                return
            if info.get("readiness") == "failed":
                raise RuntimeError("ACE-Music modelleri yüklenemedi, bkz. /var/log/ace-serve.log")
        except (requests.RequestException, ValueError):
            pass
        restarts = subprocess.run(["systemctl", "show", "-p", "NRestarts", "--value", "ace-serve.service"],
                                  capture_output=True, text=True).stdout.strip()
        if subprocess.run(["systemctl", "is-failed", "--quiet", "ace-serve.service"]).returncode == 0 \
                or (restarts.isdigit() and int(restarts) >= 2):
            subprocess.run(["systemctl", "stop", "ace-serve.service"])
            raise RuntimeError("ACE-Music servisi açılırken çöktü, bkz. /var/log/ace-serve.log")
        touch()
        time.sleep(5)
    raise RuntimeError("ACE-Music 30 dakikada hazır olmadı")


def start_engine(model):
    if model == "ace":
        start_ace()
    else:
        start_turbo()


# ------------------------------------------------------------------ jobs

def recover_orphans():
    """Jobs and tasks this box claimed before a crash/stop go back to the queue."""
    for owner in ("me", TASKS):
        items = table.query(IndexName="history", KeyConditionExpression=Key("owner").eq(owner),
                            ScanIndexForward=False, Limit=100)["Items"]
        for job in items:
            if job.get("status") != "running":
                continue
            attempts = int(job.get("attempts", 1))
            if attempts >= MAX_ATTEMPTS:
                update_job(job["id"], status="failed", stage="failed", finished_at=now(),
                           error="Sunucu iş sırasında durdu (2 deneme)")
                if job.get("kind") == "stems":
                    update_job(job["job_id"], stems_status="failed", stems_error="Sunucu iş sırasında durdu, tekrar deneyin")
                if job.get("kind") == "transcribe":
                    update_source(job["source_id"], transcribe_status="failed", transcribe_error="Sunucu iş sırasında durdu, tekrar deneyin")
                if job.get("kind") == "accompany":
                    update_accompaniment(job["source_id"], job["id"], status="failed", error="Sunucu iş sırasında durdu, tekrar deneyin")
            else:
                log("requeue orphan", job["id"])
                update_job(job["id"], status="queued", stage="queued", message="Yeniden sırada", queue="q")
                if job.get("kind") == "stems":
                    update_job(job["job_id"], stems_status="queued", stems_message="Yeniden sırada")
                if job.get("kind") == "transcribe":
                    update_source(job["source_id"], transcribe_status="queued", transcribe_message="Yeniden sırada")
                if job.get("kind") == "accompany":
                    update_accompaniment(job["source_id"], job["id"], status="queued", message="Yeniden sırada")


def claim(job):
    """Returns the claimed item as stored (with its real started_at), or None if someone else took it."""
    try:
        return table.update_item(
            Key={"id": job["id"]},
            UpdateExpression="SET #s = :r, stage = :st, message = :m, started_at = :t, updated_at = :t, "
                             "attempts = if_not_exists(attempts, :zero) + :one REMOVE #q",
            ConditionExpression="#s = :queued",
            ExpressionAttributeNames={"#s": "status", "#q": "queue"},
            ExpressionAttributeValues={":r": "running", ":st": "preparing", ":m": "Hazırlanıyor",
                                       ":t": now(), ":queued": "queued", ":zero": 0, ":one": 1},
            ReturnValues="ALL_NEW")["Attributes"]
    except table.meta.client.exceptions.ConditionalCheckFailedException:
        return None


STAGE_TEXT = {
    "queued": "GPU sırasında",
    "running": "Başlıyor",
    "transcribing": "Melodi çıkarılıyor",
    "planning": "Nota planı yazılıyor",
    "semantic": "Şarkı üretiliyor",
    "synthesis": "Akustik sentez",
    "decode": "Ses çözülüyor",
    "saving": "Kaydediliyor",
}


def model_of(job):
    return "ace" if job.get("model") == "ace" else "yue2"


MODEL_NAME = {"yue2": "YuE2", "ace": "ACE-Music"}


def process(job):
    global stop_requested
    job_id = job["id"]
    touch()
    work = WORK / job_id
    work.mkdir(parents=True, exist_ok=True)
    model = model_of(job)
    try:
        # A prepared score goes to the model directly (no SheetSage2 transcription), with cot "full"
        # when it carries chords to play to, else "melody" (YuE2); otherwise YuE2 gets the recording
        # and extracts the melody itself. ACE-Music always needs a score: without a design or words to
        # lay on the recording it gets the recording's newest melody extraction.
        score = None
        style, lyrics, cot = job["style"], job["lyrics"], job.get("cot") or "melody"
        if job.get("score_key"):
            score = s3.get_object(Bucket=BUCKET, Key=job["score_key"])["Body"].read().decode("utf-8")
            # Prepared from the recording on an earlier attempt: the lyrics and style made with it.
            lyrics, style = job.get("lyrics_sent") or lyrics, job.get("style_sent") or style
        elif job.get("prepare") or (model == "ace" and job.get("source_id")):
            # ACE-Music with no words to sing gets the recording prepared too (Arrange.fromRecording):
            # an instrumental, its melody on the beat in one meter and played by the instrument voice
            # over the song's chords. The raw extraction (odd 3/8 bars, off-beat starts, the melody
            # in Vocal with nothing to sing) made it stumble.
            prepared = prepare_from_recording(job, work)
            if prepared:
                score, lyrics, style, cot = prepared["abc"], prepared["lyrics"], prepared["style"], prepared["cot"]
        if model == "ace":
            if score is None:
                score = recording_score(job)
            result = generate_ace(job, work, score, lyrics, style)
        else:
            result = generate_yue(job, work, score, lyrics, style, cot)
        if result["status"] == "cancelled":
            update_job(job_id, status="cancelled", stage="cancelled", message="İptal edildi", finished_at=now())
            return

        update_job(job_id, stage="publishing", message="Dosyalar hazırlanıyor")
        flac, mp3, abc = result["flac"], work / "cover.mp3", result.get("abc")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(flac), "-codec:a", "libmp3lame",
                        "-b:a", "320k", str(mp3)], check=True)
        keys = {"flac_key": f"outputs/{job_id}/cover.flac", "mp3_key": f"outputs/{job_id}/cover.mp3"}
        s3.upload_file(str(flac), BUCKET, keys["flac_key"], ExtraArgs={"ContentType": "audio/flac"})
        s3.upload_file(str(mp3), BUCKET, keys["mp3_key"], ExtraArgs={"ContentType": "audio/mpeg"})
        if abc and abc.exists():
            keys["abc_key"] = f"outputs/{job_id}/score.abc"
            s3.upload_file(str(abc), BUCKET, keys["abc_key"], ExtraArgs={"ContentType": "text/plain; charset=utf-8"})
            if score is None and job.get("source_id"):
                keep_transcript(job["source_id"], abc)
        stems = stems_fields(job)
        update_job(job_id, status="succeeded", stage="done", message="Hazır", finished_at=now(), **stems,
                   duration=Decimal(str(round(float(result.get("audio_seconds") or 0), 1))),
                   truncated=result["status"] == "truncated",
                   gpu_seconds=now() - int(job.get("started_at") or now()),   # wall seconds of this attempt
                   timing=json.loads(json.dumps(result.get("timing") or {}), parse_float=lambda v: str(v)), **keys)
        if stems.get("stems_status") == "queued":
            queue_stems(job_id)
        log("done", job_id, model)
    except Exception as error:
        traceback.print_exc()
        update_job(job_id, status="failed", stage="failed", message="Hata", error=str(error)[:500],
                   finished_at=now())
    finally:
        # The last cover to finish decides whether the box stops as soon as the queue is empty.
        stop_requested = bool(job.get("stop_after"))
        subprocess.run(["rm", "-rf", str(work)])
        active.pop(job_id, None)
        touch()


def generate_yue(job, work, score, lyrics, style, cot):
    """One song by YuE2-Turbo: from the score when there is one, else from the recording.
    Returns {status, flac, abc, audio_seconds, timing}; raises RuntimeError when it fails."""
    job_id = job["id"]
    if score is None:
        source = work / Path(job["upload_key"]).name
        s3.download_file(BUCKET, job["upload_key"], str(source))
    update_job(job_id, stage="submitting", message="Modele gönderiliyor")
    # Stronger style guidance when the job asks for it (YuE2's cfg_scale; left out = its default).
    guidance = {"cfg_scale": float(job["cfg_scale"])} if job.get("cfg_scale") is not None else {}
    # The inference worker restarts itself after a failed job; wait instead of failing.
    deadline = time.time() + 10 * 60
    while True:
        touch()
        headers = {**turbo_headers(), "Idempotency-Key": job_id}
        if score is not None:
            response = requests.post(
                f"{TURBO}/v1/jobs", headers=headers, timeout=120,
                json={"style": style, "lyrics": lyrics, "seed": int(job["seed"]),
                      "cot": cot, "abc": score, **guidance})
        else:
            with source.open("rb") as handle:
                response = requests.post(
                    f"{TURBO}/v1/covers", headers=headers,
                    files={"audio": (source.name, handle)},
                    data={"style": job["style"], "lyrics": job["lyrics"], "seed": str(int(job["seed"])),
                          **{k: str(v) for k, v in guidance.items()}},
                    timeout=120)
        if response.status_code != 503 or time.time() > deadline:
            break
        update_job(job_id, message="Model hazırlanıyor, bekleniyor")
        time.sleep(5)
    if response.status_code >= 400:
        raise RuntimeError(f"Model isteği reddetti: {response.text[:300]}")
    turbo_id = response.json()["id"]
    update_job(job_id, turbo_id=turbo_id)

    last_stage = None
    last_write = 0
    while True:
        time.sleep(2)
        touch()
        status = requests.get(f"{TURBO}/v1/jobs/{turbo_id}", headers=turbo_headers(), timeout=30).json()
        record = table.get_item(Key={"id": job_id}, ProjectionExpression="cancel_requested").get("Item", {})
        if record.get("cancel_requested"):
            requests.post(f"{TURBO}/v1/jobs/{turbo_id}/cancel", headers=turbo_headers(), timeout=30)
        stage = status.get("stage") or status.get("status")
        if status["status"] in ("succeeded", "truncated", "failed", "cancelled"):
            break
        if stage != last_stage or time.time() - last_write > 10:
            update_job(job_id, stage=stage, message=STAGE_TEXT.get(stage, stage),
                       tokens=status.get("tokens") or {})
            last_stage, last_write = stage, time.time()

    if status["status"] == "cancelled":
        return {"status": "cancelled"}
    if status["status"] == "failed":
        error = status.get("error") or {}
        message = error.get("message") or ""
        if score is not None and job.get("prepare"):
            message = (f"Model kayıttan hazırlanan notadan düzenleme üretemedi: {message or 'bilinmeyen hata'}. "
                       "Tekrar deneyin ya da bestede bir eser tasarımı açıp notayı kontrol edin.")
        elif score is not None:
            message = (f"Model düzeltilmiş notadan düzenleme üretemedi: {message or 'bilinmeyen hata'}. "
                       "Notayı kontrol edin veya bestenin notasını özgün haline döndürün.")
        elif not message or message.startswith("Inference failed"):
            message = ("Model bu besteden düzenleme üretemedi (çoğunlukla melodi çıkarılamadığında olur). "
                       "Başka bir kayıt veya farklı bir kesit deneyin.")
        raise RuntimeError(message)

    flac, abc = work / "cover.flac", work / "score.abc"
    download(f"{TURBO}/v1/jobs/{turbo_id}/audio", flac)
    if not download(f"{TURBO}/v1/jobs/{turbo_id}/score", abc, required=False):
        abc = None
    result = status.get("result") or {}
    return {"status": status["status"], "flac": flac, "abc": abc,
            "audio_seconds": result.get("audio_seconds"), "timing": result.get("timing") or {}}


def recording_score(job):
    """ACE-Music sings from a score, never from audio: a cover from the recording with no words to
    lay on it (or whose words could not be laid) gets the recording's newest melody extraction, the
    one the API queued before the cover."""
    source = table.get_item(Key={"id": job.get("source_id") or "-"}).get("Item")
    versions = transcript_versions(source) if source else []
    if not versions:
        error = (source or {}).get("transcribe_error")
        raise RuntimeError("ACE-Music kayıttan doğrudan üretemez, kaydın notası gerekir; melodi notaya çıkarılamadı"
                           + (f" ({error})" if error else "") + ". Kayıtta \"Notayı çıkar\" ile tekrar deneyin ya da YuE2 ile üretin.")
    return s3.get_object(Bucket=BUCKET, Key=versions[-1]["key"])["Body"].read().decode("utf-8")


def generate_ace(job, work, score, lyrics, style):
    """One song by ACE-Music V1 Flash (its own HTTP service, worker/ace.py): the style as its
    caption, the lyrics, the score it follows (tempo, key and metre from the score's header), and a
    length that fits the score. Returns {status, flac, abc, audio_seconds, timing}."""
    sys.path.insert(0, str(APP / "worker"))
    import ace
    job_id = job["id"]
    problem = ace.text_error(style, lyrics)
    if problem:
        raise RuntimeError(problem)
    update_job(job_id, stage="submitting", message="ACE-Music'e gönderiliyor")
    body = ace.session_request(style, lyrics, job["seed"], abc=score, concurrency=MAX_PARALLEL)
    deadline = time.time() + 10 * 60
    while True:
        touch()
        response = requests.post(f"{ACE}/api/sessions", json=body, timeout=60)
        if response.status_code != 503 or time.time() > deadline:
            break
        update_job(job_id, message="ACE-Music hazırlanıyor, bekleniyor")
        time.sleep(5)
    if response.status_code >= 400:
        raise RuntimeError(f"ACE-Music isteği reddetti: {response.text[:300]}")
    session = response.json()["id"]
    update_job(job_id, turbo_id=session)

    seen, stage, last_stage, last_write, error_text, abc_text, audio_end = 0, None, None, 0, "", None, 0
    started = time.time()
    while True:
        time.sleep(2)
        touch()
        page = requests.get(f"{ACE}/api/sessions/{session}/events", params={"since": seen}, timeout=30).json()
        for event in page.get("events", []):
            seen = max(seen, int(event.get("seq") or 0))
            stage = ace.stage_of(event, stage)
            if event.get("event") == "error":
                error_text = event.get("message") or error_text
            if event.get("event") == "abc_final":
                abc_text = event.get("text")
            if event.get("event") == "audio":
                audio_end = max(audio_end, int(event.get("end") or 0))
        record = table.get_item(Key={"id": job_id}, ProjectionExpression="cancel_requested").get("Item", {})
        if record.get("cancel_requested"):
            requests.post(f"{ACE}/api/sessions/{session}/stop", json={}, timeout=30)
        status = page.get("status")
        if status in ("complete", "stopped", "failed"):
            break
        if stage and (stage != last_stage or time.time() - last_write > 10):
            message = STAGE_TEXT.get(stage, stage)
            if audio_end:
                message += f" ({audio_end / 48000:.0f} sn hazır)"
            update_job(job_id, stage=stage, message=message)
            last_stage, last_write = stage, time.time()

    if status == "stopped" and record.get("cancel_requested"):
        return {"status": "cancelled"}
    if status != "complete":
        raise RuntimeError(f"ACE-Music şarkıyı üretemedi: {error_text or status}. Tekrar deneyin"
                           + (" ya da notayı kontrol edin." if score else "."))
    flac, abc = work / "cover.flac", work / "score.abc"
    response = requests.get(f"{ACE}/api/sessions/{session}/flac", timeout=300, stream=True)
    if response.status_code != 200:
        raise RuntimeError(f"ACE-Music sesi alınamadı ({response.status_code})")
    with flac.open("wb") as handle:
        for chunk in response.iter_content(1 << 20):
            handle.write(chunk)
    abc.write_text(abc_text or score or "", encoding="utf-8")
    seconds = audio_end / 48000 if audio_end else None
    return {"status": "succeeded", "flac": flac, "abc": abc if (abc_text or score) else None,
            "audio_seconds": seconds, "timing": {"total": round(time.time() - started, 1)}}



PREPARE_TIMEOUT = 120


def prepare_from_recording(job, work):
    """A cover from the recording with words to sing, prepared like an eser tasarımı in one step:
    the source's newest SheetSage2 transcription (queued before the cover by the API) and the job's
    lyrics go through worker/prepare.js (the studio's own Arrange.fromRecording): the lyrics laid on
    the sung phrases, sections named by their tags, unsung parts given to the instrument, one
    syllable per note. Returns {abc, lyrics, style, cot} or None, and then the cover is YuE2-Turbo's
    own from the recording, as before (the reason is kept on the job)."""
    def skip(reason):
        log("prepare skipped", job["id"], reason)
        update_job(job["id"], prepare_report=[{"kind": "warn", "text": reason}])
        return None
    try:
        source = table.get_item(Key={"id": job.get("source_id") or "-"}).get("Item")
        versions = transcript_versions(source) if source else []
        if not versions:
            error = (source or {}).get("transcribe_error")
            return skip("Kaydın melodisi notaya çıkarılamadı" + (f" ({error})" if error else "")
                        + "; sözler YuE2'ye hazırlanmadan, kayıttan doğrudan gönderildi.")
        update_job(job["id"], stage="preparing", message="Sözler melodiye yerleştiriliyor")
        abc_in, request = work / "transcript.abc", work / "prepare.json"
        s3.download_file(BUCKET, versions[-1]["key"], str(abc_in))
        payload = {"lyrics": job["lyrics"], "style": job["style"], "model": model_of(job)}
        # The recording itself, for telling hummed parts from sung words (web/voicing.js): raw
        # 16 kHz mono float samples. Without it the lyrics are placed by the notes alone.
        try:
            audio, raw = work / ("source" + Path(source["key"]).suffix), work / "source.f32"
            s3.download_file(BUCKET, source["key"], str(audio))
            subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(audio), "-ac", "1", "-ar", "16000", "-f", "f32le", str(raw)],
                           check=True, timeout=120)
            payload.update(audio=str(raw), rate=16000)
        except Exception as error:
            log("prepare: recording not read for hums:", error)
        request.write_text(json.dumps(payload), encoding="utf-8")
        result = subprocess.run(["node", str(APP / "worker/prepare.js"), str(abc_in), str(request)],
                                capture_output=True, text=True, timeout=PREPARE_TIMEOUT)
        if result.returncode != 0:
            log("prepare failed:", result.stderr[-2000:])
            lines = [l for l in result.stderr.strip().splitlines() if l.strip()]
            return skip("Sözler melodiye yerleştirilemedi (" + (lines[-1][-200:] if lines else f"kod {result.returncode}")
                        + "); kayıttan doğrudan gönderildi.")
        prepared = json.loads(result.stdout)
        key = f"outputs/{job['id']}/input.abc"
        s3.put_object(Bucket=BUCKET, Key=key, Body=prepared["abc"].encode("utf-8"), ContentType="text/plain; charset=utf-8")
        update_job(job["id"], score_key=key, score_from="auto", lyrics_sent=prepared["lyrics"], style_sent=prepared["style"],
                   cot=prepared["cot"], prepare_report=prepared["report"][:20])
        return prepared
    except Exception as error:
        traceback.print_exc()
        return skip(f"Sözler melodiye yerleştirilemedi ({str(error)[:200]}); kayıttan doğrudan gönderildi.")


MAX_TRANSCRIPTS = 20


def transcript_versions(source):
    """Every melody extraction of a source, oldest first: [{id, key, at, seconds?, origin}]. A source
    from before versions has its one transcript as version v1."""
    if source.get("transcripts"):
        return list(source["transcripts"])
    if source.get("transcript_key"):
        return [{"id": "v1", "key": source["transcript_key"], "at": int(source.get("transcribed_at") or 0), "origin": "sheetsage"}]
    return []


def save_transcript(source, path, origin, seconds=None):
    """Upload one extraction as a new version and make it the source's score to edit. The oldest
    versions beyond MAX_TRANSCRIPTS go (never the new one). False when the source is gone."""
    source_id = source["id"]
    version = f"{time.strftime('%Y%m%d-%H%M%S', time.gmtime())}-{uuid.uuid4().hex[:6]}"
    key = f"sources/{source_id}.transcripts/{version}.abc"
    s3.upload_file(str(path), BUCKET, key, ExtraArgs={"ContentType": "text/plain; charset=utf-8"})
    entry = {"id": version, "key": key, "at": now(), "origin": origin}
    if seconds is not None:
        entry["seconds"] = int(seconds)
    versions = transcript_versions(source) + [entry]
    dropped, versions = versions[:-MAX_TRANSCRIPTS], versions[-MAX_TRANSCRIPTS:]
    fields = {"transcript_key": key, "transcripts": versions, "transcribed_at": now(),
              "transcribe_status": "succeeded", "transcribe_message": "Hazır"}
    if seconds is not None:
        fields["transcribe_seconds"] = int(seconds)
    if not update_source(source_id, **fields):
        s3.delete_object(Bucket=BUCKET, Key=key)   # the source was deleted meanwhile
        return False
    for old in dropped:
        s3.delete_object(Bucket=BUCKET, Key=old["key"])
    return True


def keep_transcript(source_id, abc):
    """A cover made straight from the recording transcribed it inside YuE2-Turbo: its score is that
    transcription, so it becomes the source's score to edit (unless the source already has one)."""
    try:
        source = table.get_item(Key={"id": source_id}).get("Item")
        if not source or source.get("transcript_key"):
            return
        save_transcript(source, abc, "cover")
    except Exception:
        traceback.print_exc()   # never fails the cover


VOICE_PYTHON = "/opt/yue/voice/.venv/bin/python"
VOICE_MODEL = "/opt/yue/voice/model"   # GAME medium ONNX, installed by setup-voice.sh


def voice_ready():
    return Path("/opt/yue/voice/.installed").exists() and Path(VOICE_PYTHON).exists()


def watched(command, what, output, **kwargs):
    """Start a long subprocess writing its output to the file `output`; wait_watched() waits for it."""
    with open(output, "w") as sink:
        process = subprocess.Popen(command, stdout=sink, stderr=subprocess.STDOUT, text=True, **kwargs)
    return {"what": what, "started": time.time(), "process": process, "output": output}


def wait_watched(run, timeout=TRANSCRIBE_TIMEOUT, beat=None):
    """Wait for a watched() process with the box's heartbeat; its output, or RuntimeError with its last line.
    `beat`, if given, is called about once a minute (to keep a long task from looking stale)."""
    process = run["process"]
    beaten = time.time()
    while process.poll() is None:
        touch()
        if beat and time.time() - beaten > 60:
            beaten = time.time()
            beat()
        if time.time() - run["started"] > timeout:
            process.kill()
            raise RuntimeError(f"{run['what']} {timeout // 60} dakikada bitmedi, durduruldu; tekrar deneyin")
        time.sleep(2)
    output = Path(run["output"]).read_text(errors="replace")
    if process.returncode != 0:
        log(run["what"], "failed:", output[-3000:])
        lines = [l for l in output.strip().splitlines() if l.strip()]
        raise RuntimeError(f"{run['what']}: " + (lines[-1][-300:] if lines else f"kod {process.returncode}"))
    return output


YTDLP = "/opt/yue/bin/yt-dlp"     # installed and kept fresh by boot.sh (YouTube changes often)
DENO = "/opt/yue/bin/deno"         # yt-dlp's JavaScript runtime for YouTube's player challenges
YOUTUBE_TIMEOUT = 5 * 60
YOUTUBE_COOKIES = "private/youtube-cookies.txt"   # uploaded in the studio (api/handler.py save_youtube_cookies)
YOUTUBE_SETTINGS = "__youtube__"
YOUTUBE_MAX_SECONDS = 20 * 60


def youtube_error(output, cookies):
    """What went wrong with a YouTube download, in the user's words."""
    text = output.lower()
    if "not a bot" in text or "sign in to confirm" in text or "http error 429" in text:
        if cookies:
            return ("YouTube yüklediğin çerezlerle de indirmeye izin vermedi; çerezler eskimiş olabilir. "
                    "YouTube ayarlarından çerezleri yenileyip Tekrar dene'ye bas ya da videoyu dosya olarak yükle.")
        return ("YouTube bu sunucudan çerezsiz indirmeye izin vermiyor (bot denetimi). \"YouTube'dan al\" › "
                "YouTube ayarları'ndan çerez dosyanı bir kez yükleyip Tekrar dene'ye bas, ya da videoyu dosya olarak yükle.")
    if "private video" in text:
        return ("Video gizli (özel). Liste dışı (unlisted) yap ya da videonun sahibi olan hesabın çerezlerini yükle."
                if not cookies else "Video gizli ve yüklenen çerezlerin hesabı onu göremiyor. Liste dışı (unlisted) yap.")
    if "video unavailable" in text or "does not exist" in text:
        return "Video bulunamadı ya da kaldırılmış."
    if "age" in text and "confirm your age" in text:
        return "Video yaş sınırlı; dosyayı \"Kayıt yükle\" ile yükle."
    lines = [l for l in output.strip().splitlines() if l.strip()]
    return "YouTube'dan indirilemedi: " + (lines[-1][-300:] if lines else "bilinmeyen hata")


VIDEO_EXT = (".mp4", ".mov", ".webm", ".mkv", ".m4v", ".3gp", ".avi", ".flv", ".mpg", ".mpeg", ".wmv")


def plain(text):
    return "".join(ch for ch in unicodedata.normalize("NFKD", text.lower()) if ch.isalnum())


class RemoteFile(io.RawIOBase):
    """A file at a signed URL read with HTTP ranges, so zipfile reads an archive's directory and the
    one chosen video without downloading every video in it."""

    def __init__(self, url, size):
        self.url, self.size, self.pos = url, size, 0

    @classmethod
    def open(cls, url):
        """A RemoteFile when the server answers ranges, else None."""
        with requests.get(url, headers={"Range": "bytes=0-0"}, stream=True, timeout=60) as response:
            total = response.headers.get("Content-Range", "").rpartition("/")[2]
            if response.status_code == 206 and total.isdigit():
                return io.BufferedReader(cls(url, int(total)), buffer_size=1 << 20)
            if response.status_code not in (200, 206):
                raise RuntimeError(f"Google arşivine ulaşılamadı (HTTP {response.status_code}); bağlantıların süresi dolmuş "
                                   "olabilir: Tekrar dene, stüdyo yeni bağlantı alır")
        return None

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, offset, whence=io.SEEK_SET):
        self.pos = {io.SEEK_SET: 0, io.SEEK_CUR: self.pos, io.SEEK_END: self.size}[whence] + offset
        return self.pos

    def readinto(self, buffer):
        if self.pos >= self.size or not len(buffer):
            return 0
        end = min(self.size, self.pos + len(buffer)) - 1
        for attempt in range(3):
            try:
                response = requests.get(self.url, headers={"Range": f"bytes={self.pos}-{end}"}, timeout=120)
                if response.status_code == 206:
                    break
            except requests.RequestException:
                if attempt == 2:
                    raise
        else:
            raise RuntimeError(f"Google arşivi okunamadı (HTTP {response.status_code})")
        data = response.content
        buffer[:len(data)] = data
        self.pos += len(data)
        touch()
        return len(data)


def fetch_portability(source, work):
    """The sound of a video from the user's Google Data Portability archive (the studio asked Google
    for it and passed its signed links): of the videos in it, the one whose file name is closest to
    the video's title is read out (a zip by ranges, only that video), and its sound kept as the
    source's recording."""
    source_id = source["id"]
    update_source(source_id, transcribe_status="running", transcribe_message="Google arşivinden video alınıyor")
    folder = work / "portability"
    folder.mkdir(exist_ok=True)
    # (title, opener) for every video in the archive; the opener gives the video's bytes.
    videos = []
    for n, url in enumerate(source["portability_urls"]):
        touch()
        remote = RemoteFile.open(url)
        if remote is not None and zipfile.is_zipfile(remote):
            bundle = zipfile.ZipFile(remote)
            videos += [(Path(i.filename).stem, lambda b=bundle, i=i: b.open(i)) for i in bundle.infolist()
                       if not i.is_dir() and i.filename.lower().endswith(VIDEO_EXT)]
            continue
        archive = folder / f"part{n}"
        with requests.get(url, stream=True, timeout=600) as response:
            if response.status_code != 200:
                raise RuntimeError(f"Google arşivi indirilemedi (HTTP {response.status_code}); bağlantıların süresi dolmuş "
                                   "olabilir: Tekrar dene, stüdyo yeni bağlantı alır")
            with archive.open("wb") as handle:
                for chunk in response.iter_content(1 << 20):
                    handle.write(chunk)
                    touch()
        if zipfile.is_zipfile(archive):
            bundle = zipfile.ZipFile(archive)
            videos += [(Path(i.filename).stem, lambda b=bundle, i=i: b.open(i)) for i in bundle.infolist()
                       if not i.is_dir() and i.filename.lower().endswith(VIDEO_EXT)]
        elif tarfile.is_tarfile(archive):
            bundle = tarfile.open(archive)
            videos += [(Path(i.name).stem, lambda b=bundle, i=i: b.extractfile(i)) for i in bundle.getmembers()
                       if i.isfile() and i.name.lower().endswith(VIDEO_EXT)]
        else:
            videos.append((urllib.parse.unquote(Path(urllib.parse.urlparse(url).path).stem), lambda a=archive: a.open("rb")))
    if not videos:
        raise RuntimeError("Google arşivinde video yok. Video herkese açık ya da liste dışı mı? Gizli videolar bu yolla gelmiyor.")
    title = plain(source.get("name") or "")
    name, opener = max(videos, key=lambda v: difflib.SequenceMatcher(None, plain(v[0]), title).ratio())
    log("portability videos", len(videos), [v[0] for v in videos][:50], "chosen", name)
    video = folder / "video"
    with opener() as src, video.open("wb") as dst:
        shutil.copyfileobj(src, dst, 1 << 20)
    audio = folder / "sound.flac"
    run = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(video), "-vn", "-ac", "2", str(audio)],
                         capture_output=True, text=True, timeout=600)
    if run.returncode != 0 or not audio.exists():
        raise RuntimeError("Videonun sesi ayrılamadı: " + (run.stderr.strip().splitlines() or ["?"])[-1][-300:])
    key = f"sources/{source_id}.flac"
    s3.upload_file(str(audio), BUCKET, key, ExtraArgs={"ContentType": "audio/flac"})
    if not update_source(source_id, key=key, size=audio.stat().st_size, transcribe_message="Ses alındı, melodi çıkarılacak"):
        s3.delete_object(Bucket=BUCKET, Key=key)
        raise RuntimeError("Beste bulunamadı (silinmiş olabilir)")
    table.update_item(Key={"id": source_id},
                      UpdateExpression="REMOVE import_pending, name_from_youtube, portability_urls, portability_wanted, published_at")
    log("portability fetched", source_id, name, audio.stat().st_size)
    return table.get_item(Key={"id": source_id}).get("Item") or source


def fetch_youtube(source, work):
    """The sound of the source's YouTube video, kept as the source's recording. Returns the source."""
    source_id = source["id"]
    if not Path(YTDLP).exists():
        raise RuntimeError("YouTube indirici (yt-dlp) bu sunucuda kurulu değil; GPU'yu yeniden başlatıp tekrar deneyin")
    update_source(source_id, transcribe_status="running", transcribe_message="YouTube'dan ses alınıyor")
    folder = work / "youtube"
    folder.mkdir(exist_ok=True)
    command = [YTDLP, "--no-playlist", "--no-progress", "--no-warnings", "--no-cache-dir",
               "-f", "bestaudio/best", "-x", "--max-filesize", "200M",
               "--match-filter", f"duration <= {YOUTUBE_MAX_SECONDS}",
               "--write-info-json", "-o", str(folder / "yt.%(ext)s")]
    if Path(DENO).exists():
        command += ["--js-runtimes", f"deno:{DENO}"]
    # Signed in with the user's YouTube cookies: YouTube refuses AWS addresses without them. yt-dlp
    # writes back the cookies YouTube rotates, so they are put back for the next download.
    cookies = folder / "cookies.txt"
    try:
        s3.download_file(BUCKET, YOUTUBE_COOKIES, str(cookies))
        cookies_before = cookies.read_bytes()
        command += ["--cookies", str(cookies)]
    except Exception:
        cookies, cookies_before = None, None
    command.append(f"https://www.youtube.com/watch?v={source['youtube_id']}")
    try:
        run = subprocess.run(command, capture_output=True, text=True, timeout=YOUTUBE_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"YouTube'dan indirme {YOUTUBE_TIMEOUT // 60} dakikada bitmedi; tekrar deneyin")
    audio = [f for f in folder.iterdir() if f.name.startswith("yt.") and f.suffix not in (".json", ".part", ".ytdl")]
    if cookies is not None:
        try:
            if cookies.exists() and cookies.read_bytes() != cookies_before and b"youtube.com" in cookies.read_bytes():
                s3.upload_file(str(cookies), BUCKET, YOUTUBE_COOKIES,
                               ExtraArgs={"ContentType": "text/plain", "ServerSideEncryption": "AES256"})
        except Exception:
            traceback.print_exc()
    if run.returncode != 0 or not audio:
        output = run.stdout + "\n" + run.stderr
        log("yt-dlp failed:", output[-3000:])
        if not audio and run.returncode == 0:
            raise RuntimeError(f"Video {YOUTUBE_MAX_SECONDS // 60} dakikadan uzun ya da çok büyük; kısaltıp dosya olarak yükleyin")
        message = youtube_error(output, cookies is not None)
        if cookies is not None and message.startswith("YouTube yüklediğin çerezlerle"):
            table.update_item(Key={"id": YOUTUBE_SETTINGS}, UpdateExpression="SET cookies_failed_at = :t",
                              ExpressionAttributeValues={":t": now()})
        raise RuntimeError(message)
    if cookies is not None:
        table.update_item(Key={"id": YOUTUBE_SETTINGS}, UpdateExpression="SET cookies_ok_at = :t REMOVE cookies_failed_at",
                          ExpressionAttributeValues={":t": now()})
    audio = audio[0]
    ext = audio.suffix.lstrip(".").lower() or "m4a"
    info = {}
    try:
        info = json.loads((folder / "yt.info.json").read_text())
    except Exception:
        pass
    key = f"sources/{source_id}.{ext}"
    types = {"m4a": "audio/mp4", "opus": "audio/ogg", "webm": "audio/webm", "mp3": "audio/mpeg", "ogg": "audio/ogg"}
    s3.upload_file(str(audio), BUCKET, key, ExtraArgs={"ContentType": types.get(ext, "application/octet-stream")})
    fields = {"key": key, "size": audio.stat().st_size, "transcribe_message": "Ses alındı, melodi çıkarılacak"}
    title = (info.get("title") or "").strip()
    if title and source.get("name_from_youtube"):
        fields["name"] = title[:200]
    if not update_source(source_id, **fields):
        s3.delete_object(Bucket=BUCKET, Key=key)
        raise RuntimeError("Beste bulunamadı (silinmiş olabilir)")
    table.update_item(Key={"id": source_id}, UpdateExpression="REMOVE import_pending, name_from_youtube")
    log("youtube fetched", source_id, source["youtube_id"], ext, audio.stat().st_size)
    return table.get_item(Key={"id": source_id}).get("Item") or {**source, **fields}


def process_transcribe(task):
    """The melody of one source recording, kept on the source to be edited first. Two models run side
    by side: SheetSage2 (GPU) gives the song's tempo, meter, key and chords; the voice model GAME (CPU,
    made for singing) gives the sung notes, hummed ones too. The sung notes go on SheetSage2's beat
    grid (worker/voice-score.js) and become the newest version; SheetSage2's own score is kept as the
    version before it. Either one alone still gives a score."""
    global stop_requested
    task_id, source_id = task["id"], task["source_id"]
    touch()
    work = WORK / task_id
    work.mkdir(parents=True, exist_ok=True)
    voice_run = None
    try:
        source = table.get_item(Key={"id": source_id}).get("Item")
        if not source:
            raise RuntimeError("Beste bulunamadı (silinmiş olabilir)")
        if source.get("import_pending"):
            source = fetch_portability(source, work) if source.get("portability_urls") else fetch_youtube(source, work)
        voice = voice_ready()
        models = "SheetSage2 + ses modeli" if voice else "SheetSage2"
        update_source(source_id, transcribe_status="running", transcribe_message=f"Melodi çıkarılıyor ({models})")
        update_job(task_id, stage="transcribing", message="Melodi çıkarılıyor")
        audio = work / Path(source["key"]).name
        s3.download_file(BUCKET, source["key"], str(audio))
        started = time.time()
        # The voice model runs on the CPU while SheetSage2 has the GPU.
        notes = work / "voice-notes.json"
        voice_run = watched([VOICE_PYTHON, str(APP / "worker/voice_notes.py"), VOICE_MODEL, str(audio), str(notes)],
                            "Ses modeli", work / "voice.log", cwd=str(work)) if voice else None
        stop_turbo()   # YuE2 holds most of the GPU; SheetSage2 would fall back to the much slower CPU
        out = work / "transcript.abc"
        env = {**os.environ, "HF_HOME": "/opt/yue/hf"}   # the model cache YuE2-Turbo uses
        sheet_error = None
        try:
            wait_watched(watched([TURBO_PYTHON, str(APP / "worker/transcribe.py"), str(audio), str(out)],
                                 "SheetSage2", work / "sheetsage.log", cwd="/opt/yue/turbo", env=env))
            text = out.read_text(encoding="utf-8") if out.exists() else ""
            if "V: Vocal" not in text or "V: Ins" not in text:
                raise RuntimeError("SheetSage2 beklenen notayı üretmedi (Vocal/Ins sesleri yok)")
        except Exception as error:
            sheet_error = error
            if not voice_run:
                raise
            log("sheetsage failed, the voice model's notes go on a tempo of their own:", error)
        sheet_seconds = time.time() - started
        voice_abc, voice_error = work / "voice.abc", None
        if voice_run:
            try:
                wait_watched(voice_run)
                report = subprocess.run(["node", str(APP / "worker/voice-score.js"), str(notes), str(voice_abc)]
                                        + ([str(out)] if sheet_error is None else []),
                                        capture_output=True, text=True, timeout=120)
                if report.returncode != 0 or not voice_abc.exists():
                    raise RuntimeError("Ses modelinin notaları vuruşa oturtulamadı: " + (report.stderr.strip().splitlines() or ["?"])[-1][-300:])
                log("voice score", report.stdout[-500:])
            except Exception as error:
                voice_error = error
                log("voice model failed:", error)
        if sheet_error is not None and voice_error is not None:
            raise RuntimeError(f"Melodi çıkarılamadı. {sheet_error} · {voice_error}")
        # A new version each time; the earlier extractions stay (transcript_versions). The voice
        # model's goes last, so it is the one a design or a cover from the recording starts from.
        if sheet_error is None:
            save_transcript(table.get_item(Key={"id": source_id}).get("Item") or source, out, "sheetsage", sheet_seconds)
        if voice_run and voice_error is None:
            save_transcript(table.get_item(Key={"id": source_id}).get("Item") or source, voice_abc, "voice", time.time() - started)
        note = ""
        if voice_error is not None:
            note = f"Ses modeli çalışmadı ({str(voice_error)[:150]}); SheetSage2 notası kullanılıyor"
        elif sheet_error is not None:
            note = "SheetSage2 çalışmadı; ses modelinin notaları kendi bulduğu tempoya oturtuldu (akor yok)"
        if note:
            update_source(source_id, transcribe_message=f"Hazır · {note}")
        update_job(task_id, status="succeeded", stage="done", message="Hazır", finished_at=now())
        log("transcribe done", source_id, f"{time.time() - started:.0f}s")
    except Exception as error:
        traceback.print_exc()
        update_source(source_id, transcribe_status="failed", transcribe_error=str(error)[:500])
        update_job(task_id, status="failed", stage="failed", message="Hata", error=str(error)[:500], finished_at=now())
    finally:
        stop_requested = bool(task.get("stop_after"))
        if voice_run and voice_run["process"].poll() is None:
            voice_run["process"].kill()
        subprocess.run(["rm", "-rf", str(work)])
        active.pop(task_id, None)
        touch()


def update_accompaniment(source_id, task_id, **fields):
    """One entry of the source's `accompaniments` map (created with the task by the API); never brings
    back a source that was deleted meanwhile."""
    try:
        table.update_item(Key={"id": source_id}, ConditionExpression="attribute_exists(accompaniments.#t)",
                          UpdateExpression="SET " + ", ".join(f"accompaniments.#t.#{k} = :{k}" for k in fields),
                          ExpressionAttributeNames={"#t": task_id, **{f"#{k}": k for k in fields}},
                          ExpressionAttributeValues={f":{k}": v for k, v in fields.items()})
    except table.meta.client.exceptions.ConditionalCheckFailedException:
        pass


def process_accompany(task):
    """Eşlik: Magenta RealTime 3 plays bass / drums / other along with a source recording
    (worker/accompany.py). The recording itself is never in the output: one WAV per role, lined up
    with the recording, for the user to mix with their own take."""
    global stop_requested
    task_id, source_id = task["id"], task["source_id"]
    touch()
    work = WORK / task_id
    out = work / "out"
    out.mkdir(parents=True, exist_ok=True)
    try:
        source = table.get_item(Key={"id": source_id}).get("Item")
        if not source:
            raise RuntimeError("Kayıt bulunamadı (silinmiş olabilir)")
        if not MRT_INSTALLED.exists() or not Path(MRT_PYTHON).exists():
            raise RuntimeError("Eşlik modeli (Magenta RealTime) bu sunucuda kurulamadı; teknik ekibe haber verin")
        update_accompaniment(source_id, task_id, status="running", message="Eşlik çalınıyor")
        update_job(task_id, stage="accompanying", message="Eşlik çalınıyor")
        audio = work / Path(source["key"]).name
        s3.download_file(BUCKET, source["key"], str(audio))
        wav = work / "input.wav"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(audio), "-ar", "48000", "-ac", "2",
                        "-c:a", "pcm_f32le", str(wav)], check=True, timeout=300)
        request = work / "request.json"
        request.write_text(json.dumps({"prompt": task["prompt"], "roles": list(task["roles"])}), encoding="utf-8")
        stop_turbo()   # the song models hold most of the GPU
        started = time.time()
        wait_watched(watched([MRT_PYTHON, str(APP / "worker/accompany.py"), str(wav), str(out), str(request)],
                             "Eşlik modeli", work / "accompany.log", cwd=str(work),
                             env={**os.environ, "MAGENTA_HOME": "/opt/yue/mrt/home"}),
                     timeout=ACCOMPANY_TIMEOUT,
                     # the API's janitor fails a task not updated for 30 min
                     beat=lambda: update_job(task_id, stage="accompanying"))
        result = json.loads((out / "result.json").read_text(encoding="utf-8"))
        files = []
        for made in result["files"]:
            key = f"sources/{source_id}.accompany/{task_id}/{made['file']}"
            s3.upload_file(str(out / made["file"]), BUCKET, key, ExtraArgs={"ContentType": "audio/wav"})
            files.append({"role": made["role"], "key": key})
        update_accompaniment(source_id, task_id, status="succeeded", message="Hazır", files=files,
                             seconds=int(time.time() - started), finished_at=now())
        update_job(task_id, status="succeeded", stage="done", message="Hazır", finished_at=now())
        log("accompany done", source_id, f"{time.time() - started:.0f}s")
    except Exception as error:
        traceback.print_exc()
        update_accompaniment(source_id, task_id, status="failed", message="Hata", error=str(error)[:500])
        update_job(task_id, status="failed", stage="failed", message="Hata", error=str(error)[:500], finished_at=now())
    finally:
        stop_requested = bool(task.get("stop_after"))
        subprocess.run(["rm", "-rf", str(work)])
        active.pop(task_id, None)
        touch()


def stems_fields(job):
    """Every finished cover is split into instrumental + vocals right away (same GPU session)."""
    if job.get("auto_stems") is False:
        return {}
    if Path("/opt/yue/sep/.installed").exists():
        return {"stems_status": "queued", "stems_message": "Sırada"}
    return {"stems_status": "failed", "stems_error": "Vokal ayırıcı bu sunucuda kurulu değil; teknik ekibe haber verin"}


def queue_stems(job_id):
    """Queue the split after the cover is stored; a queueing problem must never fail the cover itself."""
    try:
        created = now()
        table.put_item(Item={"id": uuid.uuid4().hex, "owner": TASKS, "kind": "stems", "job_id": job_id,
                             "queue": "q", "status": "queued", "stage": "queued", "message": "Sırada",
                             "created_at": created * 1000, "updated_at": created})
    except Exception:
        traceback.print_exc()
        update_job(job_id, stems_status="failed", stems_error="Vokal ayırma sıraya alınamadı")


def stop_turbo():
    """Free the GPU for the separator or SheetSage2: both song models leave it; the work loop starts
    the one the next cover needs when it is claimed."""
    global turbo_up, engine
    turbo_up, engine = False, None
    subprocess.run(["systemctl", "stop", "yue2-serve.service"])
    subprocess.run(["systemctl", "stop", "ace-serve.service"])


def separate(source, out):
    names = json.dumps({"Instrumental": "instrumental", "Vocals": "vocals"})
    return subprocess.run(
        [SEPARATOR, str(source), "-m", SEPARATOR_MODEL, "--model_file_dir", SEPARATOR_MODELS,
         "--output_dir", str(out), "--output_format", "FLAC", "--sample_rate", "48000",
         "--custom_output_names", names],
        capture_output=True, text=True, timeout=SEPARATOR_TIMEOUT)


def process_stems(task):
    """Split a finished cover into instrumental + vocals with BS-RoFormer."""
    task_id, job_id = task["id"], task["job_id"]
    touch()
    work = WORK / task_id
    out = work / "out"
    out.mkdir(parents=True, exist_ok=True)
    try:
        job = table.get_item(Key={"id": job_id}).get("Item")
        if not job or not job.get("flac_key"):
            raise RuntimeError("Şarkı bulunamadı")
        if not Path("/opt/yue/sep/.installed").exists():
            raise RuntimeError("Vokal ayırıcı bu sunucuda kurulamadı; teknik ekibe haber verin")
        update_job(job_id, stems_status="running", stems_message="Vokal ayrılıyor")
        source = work / "cover.flac"
        s3.download_file(BUCKET, job["flac_key"], str(source))
        stop_turbo()
        started = time.time()
        try:
            result = separate(source, out)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"Vokal ayırma {SEPARATOR_TIMEOUT // 60} dakikada bitmedi, durduruldu; tekrar deneyin")
        if result.returncode != 0 and "out of memory" in (result.stdout + result.stderr).lower():
            # Never fall back to CPU (a 4 vCPU box takes far too long): requeue for a fresh GPU attempt.
            log("separator OOM on GPU", task_id)
            if int(task.get("attempts", 1)) < MAX_ATTEMPTS:
                update_job(task_id, status="queued", stage="queued", message="Yeniden sırada", queue="q")
                update_job(job_id, stems_status="queued", stems_message="GPU doluydu, yeniden sırada")
                return
            raise RuntimeError("Vokal ayırma GPU belleğine sığmadı; tekrar deneyin")
        if result.returncode != 0:
            log("separator failed:", result.stdout[-2000:], result.stderr[-2000:])
            raise RuntimeError("Vokal ayırma başarısız: " + (result.stderr or result.stdout).strip()[-300:])
        instrumental, vocals = out / "instrumental.flac", out / "vocals.flac"
        if not instrumental.exists() or not vocals.exists():
            raise RuntimeError(f"Ayırıcı beklenen dosyaları üretmedi: {sorted(p.name for p in out.iterdir())}")
        mp3 = work / "instrumental.mp3"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(instrumental), "-codec:a", "libmp3lame",
                        "-b:a", "320k", str(mp3)], check=True)
        keys = {"instrumental_key": f"outputs/{job_id}/instrumental.flac",
                "instrumental_mp3_key": f"outputs/{job_id}/instrumental.mp3",
                "vocals_key": f"outputs/{job_id}/vocals.flac"}
        s3.upload_file(str(instrumental), BUCKET, keys["instrumental_key"], ExtraArgs={"ContentType": "audio/flac"})
        s3.upload_file(str(mp3), BUCKET, keys["instrumental_mp3_key"], ExtraArgs={"ContentType": "audio/mpeg"})
        s3.upload_file(str(vocals), BUCKET, keys["vocals_key"], ExtraArgs={"ContentType": "audio/flac"})
        update_job(job_id, stems_status="succeeded", stems_message="Hazır",
                   stems_seconds=int(time.time() - started), **keys)
        if job.get("lyric_check"):
            check_lyrics(job, vocals, work)
        update_job(task_id, status="succeeded", stage="done", message="Hazır", finished_at=now())
        log("stems done", job_id, f"{time.time() - started:.0f}s")
    except Exception as error:
        traceback.print_exc()
        update_job(job_id, stems_status="failed", stems_error=str(error)[:500])
        update_job(task_id, status="failed", stage="failed", message="Hata", error=str(error)[:500], finished_at=now())
    finally:
        subprocess.run(["rm", "-rf", str(work)])
        active.pop(task_id, None)
        touch()


def check_lyrics(job, vocals, work):
    """Söz netliği: Whisper hears the separated vocals; the score says how close that is to the
    lyrics sent (worker/lyric_check.py). Runs while YuE2 is stopped for the split; a failure here
    only marks the check, never the cover or its stems."""
    job_id = job["id"]
    try:
        if not Path("/opt/yue/asr/.installed").exists():
            raise RuntimeError("Söz netliği ölçümü bu sunucuda kurulu değil")
        update_job(job_id, lyric_status="running")
        sys.path.insert(0, str(APP / "worker"))
        from lyric_check import language_of
        lyrics = job.get("lyrics_sent") or job.get("lyrics") or ""
        (work / "lyrics.txt").write_text(lyrics, encoding="utf-8")
        out = work / "lyric-check.json"
        result = subprocess.run(
            [ASR_PYTHON, str(APP / "worker/lyric_check.py"), str(vocals), str(work / "lyrics.txt"),
             language_of(job.get("style"), lyrics) or "-", str(out)],
            capture_output=True, text=True, timeout=ASR_TIMEOUT,
            env={**os.environ, "HF_HOME": "/opt/yue/asr/hf", "HF_HUB_OFFLINE": "1"})
        if result.returncode != 0:
            log("lyric check failed:", result.stdout[-2000:], result.stderr[-2000:])
            raise RuntimeError((result.stderr or result.stdout).strip()[-300:] or "Whisper başarısız")
        found = json.loads(out.read_text(encoding="utf-8"))
        update_job(job_id, lyric_status="succeeded", lyric_score=found["score"], lyric_heard=found["heard"][:4000])
    except Exception as error:
        traceback.print_exc()
        message = "Whisper süre aşımına uğradı" if isinstance(error, subprocess.TimeoutExpired) else str(error)
        update_job(job_id, lyric_status="failed", lyric_error=message[:300])


def download(url, path, required=True):
    response = requests.get(url, headers=turbo_headers(), timeout=300, stream=True)
    if response.status_code != 200:
        if required:
            raise RuntimeError(f"İndirme başarısız: {url} -> {response.status_code}")
        return False
    with path.open("wb") as handle:
        for chunk in response.iter_content(1 << 20):
            handle.write(chunk)
    return True


def work_loop():
    set_state("ready", "Hazır")
    log(f"boot-to-ready {time.monotonic() - BOOT_STARTED:.0f}s")
    table.update_item(Key={"id": WORKER_ID}, UpdateExpression="SET boot_seconds = :b",
                      ExpressionAttributeValues={":b": int(time.monotonic() - BOOT_STARTED)})
    touch()
    kinds = {}          # job id -> "transcribe" / "cover" / "stems" for the running work
    models = {}         # job id -> "yue2" / "ace" for the running covers
    idle_minutes, idle_checked = IDLE_MINUTES, 0.0
    while True:
        if time.time() - idle_checked > 30:
            # The API publishes the current idle limit; /etc/yue.env is frozen at first boot.
            idle_checked = time.time()
            try:
                value = table.get_item(Key={"id": WORKER_ID}, ProjectionExpression="idle_minutes").get("Item", {}).get("idle_minutes")
                if value:
                    idle_minutes = int(value)
            except Exception:
                traceback.print_exc()
        queue = []
        if len(active) < MAX_PARALLEL:
            queue = table.query(IndexName="queue", KeyConditionExpression=Key("queue").eq("q"),
                                Limit=25)["Items"]
            # Transcriptions first (quick, and the user waits on them to edit the score), then covers,
            # then separations. Transcription and separation stop YuE2 to get the whole GPU, so they
            # run alone: once the running covers are done, and no cover starts until they finish.
            order = {"transcribe": 0, "stems": 2, "accompany": 2}
            queue.sort(key=lambda item: order.get(item.get("kind"), 1))
            kind_of = lambda item: item.get("kind") if item.get("kind") in EXCLUSIVE else "cover"
            covers_waiting = any(kind_of(item) == "cover" for item in queue)
            transcribe_waiting = any(kind_of(item) == "transcribe" for item in queue)
            for job in queue:
                if len(active) >= MAX_PARALLEL or any(kinds.get(i) in EXCLUSIVE for i in list(active)):
                    break
                kind = kind_of(job)
                if kind in EXCLUSIVE and active:
                    continue
                if kind in ("stems", "accompany") and covers_waiting:
                    continue
                if kind == "cover" and transcribe_waiting:
                    continue
                if kind == "cover":
                    # One song model on the GPU at a time: a cover for the other one waits until the
                    # running covers are done, then the models swap.
                    model = model_of(job)
                    if any(kinds.get(i) == "cover" and models.get(i) != model for i in list(active)):
                        continue
                    if engine != model:
                        try:
                            start_engine(model)
                        except Exception as error:
                            if model != "ace":
                                raise
                            # ACE-Music could not start (not installed, or it failed to load): its
                            # covers fail with the reason, YuE2's go on.
                            traceback.print_exc()
                            claimed = claim(job)
                            if claimed:
                                update_job(job["id"], status="failed", stage="failed", message="Hata",
                                           error=str(error)[:500], finished_at=now())
                            continue
                    models[job["id"]] = model
                claimed = claim(job)
                if claimed:
                    log("claimed", kind, job["id"])
                    target = {"stems": process_stems, "transcribe": process_transcribe,
                              "accompany": process_accompany}.get(kind, process)
                    thread = threading.Thread(target=target, args=(claimed,), daemon=True)
                    active[job["id"]] = thread
                    kinds[job["id"]] = kind
                    thread.start()
        busy = bool(active)
        if any(kinds.get(i) == "stems" for i in list(active)):
            message = "Vokal ayrılıyor"
        elif any(kinds.get(i) == "transcribe" for i in list(active)):
            message = "Nota çıkarılıyor"
        elif any(kinds.get(i) == "accompany" for i in list(active)):
            message = "Eşlik çalınıyor"
        else:
            message = f"{len(active)} düzenleme yapılıyor" if busy else "Hazır, iş bekliyor"
        with state_lock:
            state.update(state="busy" if busy else "ready", message=message)
        idle = time.time() - last_activity
        if not busy and stop_requested and not queue and idle > STOP_GRACE:
            power_off("Üretim bitti, GPU kapatılıyor")
        if not busy and idle > idle_minutes * 60:
            power_off(f"{idle_minutes} dk boşta kaldı, GPU kapanıyor")
        time.sleep(3)


def power_off(message):
    set_state("stopping", message)
    log(message)
    subprocess.run(["systemctl", "stop", "yue2-serve.service"])
    subprocess.run(["systemctl", "stop", "ace-serve.service"])
    subprocess.run(["systemctl", "poweroff"])
    time.sleep(300)


def main():
    threading.Thread(target=heartbeat_loop, daemon=True).start()
    try:
        recover_orphans()
        run_setup()
        work_loop()       # YuE2 is loaded lazily, only when a cover is claimed (a stems-only boot never loads it)
    except Exception as error:
        traceback.print_exc()
        set_state("error", f"Hata: {str(error)[:300]}")
        # Stay up briefly for debugging via SSM, then power off so nothing burns money.
        time.sleep(20 * 60)
        subprocess.run(["systemctl", "poweroff"])


if __name__ == "__main__":
    main()
