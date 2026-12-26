"""yue API (Lambda Function URL behind CloudFront /api/*) and janitor.

The GPU instance is normally stopped. Submitting a job starts it; the worker
agent on the instance stops it after YUE_IDLE_MINUTES without work, and the
janitor (every minute) is the safety net for both directions.
"""
import base64
from datetime import datetime
from decimal import Decimal
import hashlib
import hmac
import json
import math
import os
import re
import secrets
import time
import unicodedata
import urllib.error
from urllib.parse import quote
import urllib.parse
import urllib.request
import uuid

import boto3
from boto3.dynamodb.conditions import Key
from botocore.config import Config
from botocore.exceptions import ClientError

REGION = os.environ.get("AWS_REGION", "eu-central-1")
BUCKET = os.environ["YUE_BUCKET"]
TABLE = os.environ["YUE_TABLE"]
INSTANCE_ID = os.environ["YUE_INSTANCE_ID"]
PRIMARY_TYPE = os.environ.get("YUE_PRIMARY_TYPE", "g6.xlarge")
FALLBACK_TYPES = [t for t in os.environ.get("YUE_FALLBACK_TYPES", "").split(",") if t]
IDLE_MINUTES = int(os.environ.get("YUE_IDLE_MINUTES", "10"))
PASSCODE_PARAM = os.environ.get("YUE_PASSCODE_PARAM", "/yue/passcode")

OWNER = "me"
# Other item kinds share the table and the `history` index under their own owner value.
FOLDERS = "folders"
SOURCES = "sources"
STYLES = "styles"
DESIGNS = "designs"        # a source's named scores to make covers from (score, lyrics, layout, tracks)
MAX_DESIGNS = 40
ACE_TEXT = 4096            # ACE-Music reads at most this many characters of style and lyrics together
MAX_VARIANTS = 4           # variants of one request, each its own job with its own seed
TASKS = "tasks"            # GPU queue items that are not covers (stem separation)
STEM_KEYS = ("instrumental_key", "instrumental_mp3_key", "vocals_key")
WORKER_ID = "__worker__"
MAX_UPLOAD = 40 * 1024 * 1024
AUDIO_EXT = {"mp3", "wav", "flac", "m4a", "aac", "ogg", "opus", "webm", "aiff", "aif"}
# A running job that has not been touched for this long is considered lost.
STALE_RUNNING_SECONDS = 30 * 60
# start_instances refusals that mean "try another type / try later", not a bug.
CAPACITY_ERRORS = ("InsufficientInstanceCapacity", "Unsupported", "InstanceLimitExceeded", "VcpuLimitExceeded")
# Seconds an API request may spend walking GPU types before it answers.
QUICK_START_BUDGET = 12
# Agent heartbeat older than this means the agent is dead.
STALE_HEARTBEAT_SECONDS = 15 * 60

s3 = boto3.client("s3", region_name=REGION,
                  config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}))
ec2 = boto3.client("ec2", region_name=REGION)
ssm = boto3.client("ssm", region_name=REGION)
table = boto3.resource("dynamodb", region_name=REGION).Table(TABLE)

_passcode = None


def now():
    return int(time.time())


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def response(status, body):
    return {
        "statusCode": status,
        "headers": {"content-type": "application/json", "cache-control": "no-store"},
        "body": json.dumps(body, default=_json_default),
    }


def _json_default(value):
    # DynamoDB returns Decimal
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    raise TypeError(type(value))


def passcode():
    global _passcode
    if _passcode is None:
        _passcode = ssm.get_parameter(Name=PASSCODE_PARAM, WithDecryption=True)["Parameter"]["Value"]
    return _passcode


def authorize(headers):
    given = headers.get("x-passcode", "")
    if not given or not hmac.compare_digest(given.encode(), passcode().encode()):
        raise HttpError(401, "Şifre hatalı")


def parse_body(event):
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode()
    if not raw:
        return {}
    try:
        body = json.loads(raw)
    except json.JSONDecodeError:
        raise HttpError(400, "Geçersiz JSON")
    if not isinstance(body, dict):
        raise HttpError(400, "Geçersiz istek")
    return body


# ---------------------------------------------------------------- GPU control

def describe_gpu():
    reservations = ec2.describe_instances(InstanceIds=[INSTANCE_ID])["Reservations"]
    instance = reservations[0]["Instances"][0]
    return {"state": instance["State"]["Name"], "type": instance["InstanceType"],
            "launched_at": int(instance["LaunchTime"].timestamp())}


def ensure_gpu(quick=False):
    """Start the GPU if it is stopped. Falls back to other instance types when
    AWS has no capacity for the current one. Returns the resulting state.

    Every call walks all the types (a failed start answers in about a second).
    quick=True (API requests) stops early once QUICK_START_BUDGET seconds are
    spent, so the request stays well under CloudFront's 30 s origin timeout;
    the janitor (every minute) keeps retrying while jobs wait."""
    gpu = describe_gpu()
    if gpu["state"] in ("running", "pending"):
        return gpu["state"]
    if gpu["state"] != "stopped":
        # stopping / shutting-down: the janitor starts it on its next tick.
        return gpu["state"]
    candidates = [gpu["type"]] + [t for t in dict.fromkeys([PRIMARY_TYPE] + FALLBACK_TYPES) if t != gpu["type"]]
    started = time.monotonic()
    tried, last_error = [], None
    for instance_type in candidates:
        if quick and tried and time.monotonic() - started > QUICK_START_BUDGET:
            break
        tried.append(instance_type)
        try:
            if instance_type != gpu["type"]:
                ec2.modify_instance_attribute(InstanceId=INSTANCE_ID, InstanceType={"Value": instance_type})
                gpu["type"] = instance_type
            ec2.start_instances(InstanceIds=[INSTANCE_ID])
            set_worker(requested_type=instance_type, start_requested_at=now(), idle_minutes=IDLE_MINUTES,
                       state="booting", message="GPU sunucusu açılıyor")
            return "pending"
        except ClientError as error:
            code = error.response["Error"]["Code"]
            last_error = code
            if code not in CAPACITY_ERRORS:
                raise
            print(f"start failed on {instance_type}: {code}")
    worker = get_worker()
    t = now()
    since = int(worker.get("no_capacity_since") or 0) if worker.get("state") == "no_capacity" else 0
    message = (f"AWS'de şu an GPU kapasitesi yok ({', '.join(tried)} denendi, {last_error}); "
               "her dakika tekrar deneniyor, kapasite açılınca işler kendiliğinden başlar")
    set_worker(state="no_capacity", message=message, tried_types=tried, last_capacity_try_at=t,
               no_capacity_since=since or t)
    return "no_capacity"


def stop_gpu(reason, failed=False):
    """failed=True (dead agent, stuck box) and an existing worker error are latched: the state stays
    "error" so the janitor does not restart a broken box on its own (only a user action retries)."""
    gpu = describe_gpu()
    if gpu["state"] in ("running", "pending"):
        print(f"stopping GPU: {reason}")
        ec2.stop_instances(InstanceIds=[INSTANCE_ID])
        if failed or get_worker().get("state") == "error":
            set_worker(state="error", message=reason)
        else:
            set_worker(state="stopping", message=reason)
        return True
    return False


def set_worker(**fields):
    fields["updated_at"] = now()
    names = {f"#{k}": k for k in fields}
    values = {f":{k}": v for k, v in fields.items()}
    table.update_item(Key={"id": WORKER_ID},
                      UpdateExpression="SET " + ", ".join(f"#{k} = :{k}" for k in fields),
                      ExpressionAttributeNames=names, ExpressionAttributeValues=values)


def get_worker():
    return table.get_item(Key={"id": WORKER_ID}).get("Item") or {}


# ---------------------------------------------------------------- jobs

def queued_jobs():
    return table.query(IndexName="queue", KeyConditionExpression=Key("queue").eq("q"))["Items"]


def recent_jobs(limit=60):
    return table.query(IndexName="history", KeyConditionExpression=Key("owner").eq(OWNER),
                       ScanIndexForward=False, Limit=limit)["Items"]


def all_items(owner):
    """Every item of one kind, newest first (single user, so this stays small)."""
    items, kwargs = [], {}
    while True:
        page = table.query(IndexName="history", KeyConditionExpression=Key("owner").eq(owner),
                           ScanIndexForward=False, **kwargs)
        items += page["Items"]
        if "LastEvaluatedKey" not in page:
            return items
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def get_item(item_id, owner, missing):
    item = table.get_item(Key={"id": item_id}).get("Item")
    if not item or item.get("owner") != owner:
        raise HttpError(404, missing)
    return item


def presign_get(key, filename=None):
    params = {"Bucket": BUCKET, "Key": key}
    if filename:
        # S3 only accepts ISO-8859-1 header values, so Turkish letters (ı, ş, ğ) go in the
        # RFC 5987 filename* parameter, with an ASCII fallback for old clients.
        ascii_name = unicodedata.normalize("NFKD", filename.replace("ı", "i").replace("İ", "I"))
        ascii_name = ascii_name.encode("ascii", "ignore").decode() or "duzenleme"
        params["ResponseContentDisposition"] = (
            f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{quote(filename)}')
    return s3.generate_presigned_url("get_object", Params=params, ExpiresIn=6 * 3600)


def safe_filename(title, ext):
    base = re.sub(r"[^\w\- ]+", "", title or "duzenleme", flags=re.UNICODE).strip() or "duzenleme"
    return f"{base[:60]}.{ext}"


def public_job(job):
    out = {k: job.get(k) for k in (
        "id", "group", "title", "style", "lyrics", "seed", "status", "stage", "message", "error",
        "created_at", "started_at", "finished_at", "duration", "source_name", "tokens", "variant",
        "upload_key", "folder_id", "source_id", "stems_status", "stems_message", "stems_error", "lyrics_start", "lyrics_layout",
        "style_base", "design_id", "design_name", "lyric_status", "lyric_error", "lyric_heard")}
    out["lyric_check"] = bool(job.get("lyric_check"))
    out["model"] = job.get("model") or "yue2"
    out["lyric_score"] = int(job["lyric_score"]) if job.get("lyric_score") is not None else None
    out["instrumental"] = bool(job.get("instrumental"))
    out["cfg_scale"] = float(job["cfg_scale"]) if job.get("cfg_scale") is not None else None
    out["cot"] = job.get("cot") or ("melody" if job.get("score_key") else None)
    # Where the score YuE2 got came from: "prepared" (laid out in the timeline and converted by the
    # browser), "edited" (the source's corrected score), "transcript" (the source's saved transcription),
    # or none (the recording was transcribed in the job). Older jobs with a score only had edited ones.
    out["score_from"] = job.get("score_from") or ("edited" if job.get("score_key") else None)
    # A cover prepared from the recording in one step: what YuE2 got, and what was done for it.
    out["prepare_report"] = job.get("prepare_report") or []
    out["lyrics_sent"] = job.get("lyrics_sent")
    out["edited_score"] = bool(job.get("score_key"))
    out["liked"] = bool(job.get("liked"))
    out["note"] = job.get("note") or ""
    if job.get("stems_status") == "succeeded":
        name = job.get("title")
        out["instrumental_url"] = presign_get(job["instrumental_mp3_key"])
        out["vocals_url"] = presign_get(job["vocals_key"])
        out["instrumental_download"] = presign_get(job["instrumental_key"], safe_filename(f"{name} (altyapı)", "flac"))
        out["instrumental_mp3_download"] = presign_get(job["instrumental_mp3_key"], safe_filename(f"{name} (altyapı)", "mp3"))
        out["vocals_download"] = presign_get(job["vocals_key"], safe_filename(f"{name} (vokal)", "flac"))
    if job.get("status") == "succeeded":
        if job.get("mp3_key"):
            out["mp3_url"] = presign_get(job["mp3_key"])
            out["mp3_download"] = presign_get(job["mp3_key"], safe_filename(job.get("title"), "mp3"))
        if job.get("flac_key"):
            out["flac_download"] = presign_get(job["flac_key"], safe_filename(job.get("title"), "flac"))
        if job.get("abc_key"):
            out["abc_download"] = presign_get(job["abc_key"], safe_filename(job.get("title"), "abc"))
    if job.get("upload_key"):
        out["source_url"] = presign_get(job["upload_key"])
    return out


def get_job(job_id):
    return get_item(job_id, OWNER, "Kayıt bulunamadı")


def validate_text(body, name, limit, required=True):
    value = body.get(name)
    if value is None or (isinstance(value, str) and not value.strip()):
        if required:
            raise HttpError(400, f"'{name}' gerekli")
        return None
    if not isinstance(value, str) or len(value) > limit:
        raise HttpError(400, f"'{name}' geçersiz veya çok uzun")
    return value.strip()


def validate_flag(body, name, default=None):
    value = body.get(name, default)
    if not isinstance(value, bool):
        raise HttpError(400, f"{name} true/false olmalı")
    return value


def create_upload(body):
    name = validate_text(body, "filename", 200)
    size = body.get("size")
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in AUDIO_EXT:
        raise HttpError(400, "Desteklenen formatlar: " + ", ".join(sorted(AUDIO_EXT)))
    if not isinstance(size, int) or size <= 0 or size > MAX_UPLOAD:
        raise HttpError(400, "Dosya en fazla 40 MB olabilir")
    key = f"uploads/{uuid.uuid4().hex}.{ext}"
    content_type = body.get("content_type") or "application/octet-stream"
    url = s3.generate_presigned_url("put_object", ExpiresIn=900,
                                    Params={"Bucket": BUCKET, "Key": key, "ContentType": content_type})
    return {"key": key, "url": url, "content_type": content_type}


def check_upload_size(key):
    """The presigned PUT does not cap the size; enforce the limit on what was really stored."""
    try:
        head = s3.head_object(Bucket=BUCKET, Key=key)
    except ClientError:
        raise HttpError(400, "Yüklenen dosya bulunamadı, tekrar yükleyin")
    if head["ContentLength"] > MAX_UPLOAD:
        if key.startswith("uploads/"):
            s3.delete_object(Bucket=BUCKET, Key=key)
        raise HttpError(400, "Dosya en fazla 40 MB olabilir")
    return head


def create_jobs(body):
    # Every arrangement belongs to a song (folder); there are no unfiled ones.
    if not body.get("folder_id"):
        raise HttpError(400, "Önce bir şarkı seç; her düzenleme bir şarkıya ait olmalı")
    folder_id = validate_text(body, "folder_id", 32)
    source_id = validate_text(body, "source_id", 32, required=False)
    design_id = validate_text(body, "design_id", 32, required=False)
    get_folder(folder_id)
    score_key = score_text = score_from = None
    design = None
    if design_id:
        design = get_item(design_id, DESIGNS, "Eser tasarımı bulunamadı")
        if design.get("source_id") != source_id:
            raise HttpError(400, "Eser tasarımı bu besteye ait değil")
    if body.get("abc") is not None:
        # The score the browser prepared from the timeline (lyrics laid on it, unsung bars given to the
        # instrument, sections named after the lyrics). It goes to YuE2 as it is.
        if not source_id:
            raise HttpError(400, "Hazırlanmış nota yalnızca bir besteyle kullanılabilir")
        check_score(body["abc"])
        score_text, score_from = body["abc"], "prepared"
    if source_id:
        source = get_item(source_id, SOURCES, "Beste bulunamadı")
        if source.get("import_pending"):
            raise HttpError(409, "Bu kaydın sesi YouTube'dan henüz alınmadı")
        upload_key, body["source_name"] = source["key"], source["name"]
        if score_text is None and design:
            score_key, score_from = design["score_key"], "design"
        # Without a design (or a prepared score) the cover is made from the recording: YuE2 extracts
        # the melody itself.
    else:
        upload_key = validate_text(body, "upload_key", 200)
    # The song model: YuE2 (the default) or ACE-Music V1 Flash (worker/ace.py). Both read the same
    # prepared score; ACE-Music never works from audio, so a cover from the recording gets the
    # recording's melody extraction first.
    model = body.get("model", "yue2")
    if model not in ("yue2", "ace"):
        raise HttpError(400, "model yue2 ya da ace olmalı")
    if model == "ace" and not source_id:
        raise HttpError(400, "ACE-Music için kayıt bir şarkıya (besteye) eklenmiş olmalı; nota ondan çıkarılır")
    if not re.fullmatch(r"(uploads|sources)/[0-9a-f]{32}\.[a-z0-9]+", upload_key):
        raise HttpError(400, "Geçersiz dosya anahtarı")
    check_upload_size(upload_key)
    style = validate_text(body, "style", 2000)
    lyrics = validate_text(body, "lyrics", 16000)
    style_base = validate_text(body, "style_base", 2000, required=False)
    layout = validate_lyrics_layout(body.get("lyrics_layout"))
    title = validate_text(body, "title", 120, required=False) or "Adsız düzenleme"
    source_name = validate_text(body, "source_name", 200, required=False)
    auto_stems = body.get("stems", True)
    if not isinstance(auto_stems, bool):
        raise HttpError(400, "stems true/false olmalı")
    stop_after = body.get("stop_gpu", False)
    if not isinstance(stop_after, bool):
        raise HttpError(400, "stop_gpu true/false olmalı")
    variants = body.get("variants", 1)
    if isinstance(variants, bool) or variants not in range(1, MAX_VARIANTS + 1):
        raise HttpError(400, f"variants 1 ile {MAX_VARIANTS} arasında olmalı")
    # Söz netliği: Whisper hears each variant's separated vocals and scores them against the
    # lyrics (worker/lyric_check.py), so the clearest of several can be told apart. Needs the split.
    lyric_check = body.get("lyric_check", False)
    if not isinstance(lyric_check, bool):
        raise HttpError(400, "lyric_check true/false olmalı")
    if lyric_check and not auto_stems:
        raise HttpError(400, "Söz netliği ölçümü için altyapı ve vokal ayırma açık olmalı")
    # The planning mode YuE2 gets with the score: "full" when the score carries chords to play to,
    # "melody" when it is the melody alone (the accompaniment is YuE2's own).
    cot = body.get("cot", "melody")
    if cot not in ("melody", "full"):
        raise HttpError(400, "cot melody ya da full olmalı")
    if cot == "full" and score_text is None and not score_key:
        raise HttpError(400, "cot=full yalnızca bir notayla (eser tasarımı) kullanılabilir")
    # How strongly YuE2 follows the style and lyrics (classifier-free guidance). None = YuE2's own
    # default (1.0 with a score). Anything else runs YuE2's slower PyTorch path.
    cfg_scale = body.get("cfg_scale")
    if cfg_scale is not None and (isinstance(cfg_scale, bool) or not isinstance(cfg_scale, (int, float))
                                  or not math.isfinite(cfg_scale) or not 1 <= cfg_scale <= 3):
        raise HttpError(400, "cfg_scale 1 ile 3 arasında bir sayı olmalı")
    # An instrumental version (no words; the melody played by the instrument voice): kept for the
    # job card. It needs the prepared score it is made from.
    instrumental = body.get("instrumental", False)
    if not isinstance(instrumental, bool):
        raise HttpError(400, "instrumental true/false olmalı")
    if instrumental and score_text is None:
        raise HttpError(400, "Enstrümantal yalnızca bir eser tasarımının notasıyla yapılabilir")
    # A cover from the recording with words to sing is prepared on the GPU box like an eser tasarımı,
    # in one step: the recording's melody is transcribed (once per source, before the cover), the
    # lyrics are laid on its phrases and named by their tags (worker/prepare.js), then YuE2 gets that
    # score. Without a transcription the cover falls back to YuE2-Turbo's own.
    prepare = bool(source_id) and score_text is None and not score_key and has_words(lyrics)
    # ACE-Music from the recording with no words to lay on it: it gets the recording's newest melody
    # extraction as it is (queued like a prepared cover's).
    needs_transcript = model == "ace" and score_text is None and not score_key
    if model == "ace":
        cfg_scale = None   # YuE2's guidance; ACE-Music's own default is its evaluated recipe
        if score_text is not None and len(style.strip()) + len(lyrics.strip()) > ACE_TEXT:
            raise HttpError(400, f"ACE-Music stil ve sözü birlikte en çok {ACE_TEXT} karakter okur; "
                                 f"bu istek {len(style.strip()) + len(lyrics.strip())} karakter. Sözü ya da stili kısalt.")
    seed = body.get("seed")
    if seed is None:
        seed = int.from_bytes(os.urandom(4), "big") & 0x7FFFFFFF
    if not isinstance(seed, int) or not 0 <= seed < 2**31:
        raise HttpError(400, "seed 0 ile 2^31 arasında bir tam sayı olmalı")

    group = uuid.uuid4().hex[:12]
    created = now()
    jobs = []
    for index in range(variants):
        job = {
            "id": uuid.uuid4().hex, "owner": OWNER, "group": group, "variant": index + 1,
            "queue": "q", "created_at": created * 1000 + index, "updated_at": created,
            "status": "queued", "stage": "queued", "message": "Sırada",
            "title": title, "style": style, "lyrics": lyrics, "seed": seed + index * 7919,
            "upload_key": upload_key, "source_name": source_name,
        }
        job["folder_id"] = folder_id
        if source_id:
            job["source_id"] = source_id
        if design:
            job["design_id"], job["design_name"] = design["id"], design["name"]
        if score_key or score_text is not None:
            # A copy, so saving or resetting the source's score later does not change a queued job.
            job["score_key"], job["score_from"] = f"outputs/{job['id']}/input.abc", score_from
            if score_text is not None:
                s3.put_object(Bucket=BUCKET, Key=job["score_key"], Body=score_text.encode("utf-8"),
                              ContentType="text/plain; charset=utf-8")
            else:
                s3.copy_object(Bucket=BUCKET, Key=job["score_key"], CopySource={"Bucket": BUCKET, "Key": score_key},
                               ContentType="text/plain; charset=utf-8", MetadataDirective="REPLACE")
        if prepare:
            job["prepare"] = True
        if model == "ace":
            job["model"] = "ace"
        if cot == "full":
            job["cot"] = "full"
        if instrumental:
            job["instrumental"] = True
        elif lyric_check:
            job["lyric_check"] = True
        if cfg_scale is not None and cfg_scale != 1:
            job["cfg_scale"] = Decimal(str(round(float(cfg_scale), 2)))
        if style_base and style_base != style:
            job["style_base"] = style_base   # the style as written, before the tracks were added to it
        if layout:
            job["lyrics_layout"] = layout
        if not auto_stems:
            job["auto_stems"] = False
        if stop_after:
            job["stop_after"] = True
        table.put_item(Item=job)
        jobs.append(job)
    if prepare or needs_transcript:
        queue_transcription(source, stop_after=False)
    gpu_state = ensure_gpu(quick=True)
    return {"jobs": [public_job(j) for j in jobs], "gpu": gpu_state}


def cancel_job(job_id):
    job = get_job(job_id)
    if job["status"] == "queued":
        table.update_item(Key={"id": job_id}, UpdateExpression="SET #s = :c, stage = :c, message = :m, updated_at = :t REMOVE #q",
                          ConditionExpression="#s = :queued",
                          ExpressionAttributeNames={"#s": "status", "#q": "queue"},
                          ExpressionAttributeValues={":c": "cancelled", ":m": "İptal edildi", ":t": now(), ":queued": "queued"})
    elif job["status"] == "running":
        table.update_item(Key={"id": job_id}, UpdateExpression="SET cancel_requested = :y, updated_at = :t",
                          ExpressionAttributeValues={":y": True, ":t": now()})
    return public_job(get_job(job_id))


def delete_job(job_id):
    job = get_job(job_id)
    if job["status"] in ("queued", "running"):
        raise HttpError(409, "Önce işi iptal edin")
    if job.get("stems_status") in ("queued", "running"):
        raise HttpError(409, "Vokal ayırma sürüyor, bitmesini bekleyin")
    for key in ("mp3_key", "flac_key", "abc_key", "score_key") + STEM_KEYS:
        if job.get(key):
            s3.delete_object(Bucket=BUCKET, Key=job[key])
    table.delete_item(Key={"id": job_id})
    return {"deleted": job_id}


def request_stems(job_id):
    """Queue BS-RoFormer vocal/instrumental separation of a finished cover."""
    job = get_job(job_id)
    if job.get("status") != "succeeded" or not job.get("flac_key"):
        raise HttpError(409, "Önce düzenleme tamamlanmalı")
    if job.get("stems_status") in ("queued", "running", "succeeded"):
        return {"job": public_job(job), "gpu": describe_gpu()["state"]}
    created = now()
    table.put_item(Item={"id": uuid.uuid4().hex, "owner": TASKS, "kind": "stems", "job_id": job_id,
                         "queue": "q", "status": "queued", "stage": "queued", "message": "Sırada",
                         "created_at": created * 1000, "updated_at": created})
    table.update_item(Key={"id": job_id},
                      UpdateExpression="SET stems_status = :q, stems_message = :m REMOVE stems_error",
                      ExpressionAttributeValues={":q": "queued", ":m": "Sırada"})
    gpu_state = ensure_gpu(quick=True)
    return {"job": public_job(get_job(job_id)), "gpu": gpu_state}


def validate_lyrics_layout(layout):
    """Where the lyrics sit under the vocal notes in the score views (display only, YuE2 never sees it).
    Section form: starts = the note each lyric section starts on (null = automatic), holds = notes that
    hold the syllable before, doubles = notes that carry two syllables. Timeline form: map = the note of
    every syllable (null = none), lyrics = the arrangement's lyrics with corrected letters; at = the L:
    unit (from the start of the song) each syllable's note starts on, so the syllables find their notes
    again after the score is edited; melisma = per syllable, how many notes after its own it is sung
    over (null = automatic). Notes are numbered from 0."""
    if layout is None:
        return None
    note = lambda n: isinstance(n, int) and not isinstance(n, bool) and 0 <= n < 100000
    lists = ("starts", "holds", "doubles", "map", "at", "melisma")
    if (not isinstance(layout, dict) or set(layout) - {*lists, "lyrics"}
            or not all(isinstance(layout.get(k, []), list) and len(layout.get(k, [])) <= 20000 for k in lists)
            or not all(n is None or note(n) for k in ("starts", "map", "at", "melisma") for n in layout.get(k, []))
            or not all(note(n) for k in ("holds", "doubles") for n in layout.get(k, []))):
        raise HttpError(400, "lyrics_layout geçersiz")
    out = {k: layout[k] for k in lists if k in layout}
    if "lyrics" in layout:
        out["lyrics"] = validate_text(layout, "lyrics", 16000, required=False) or ""
    if "map" in out or "at" in out:
        return out
    return out if any(n is not None for k in out for n in out[k]) else None


def update_job_fields(job_id, body):
    job = get_job(job_id)
    fields = {}
    if "liked" in body:
        if not isinstance(body["liked"], bool):
            raise HttpError(400, "liked true/false olmalı")
        fields["liked"] = body["liked"]
    if "folder_id" in body:
        folder_id = body["folder_id"]
        if not isinstance(folder_id, str):
            raise HttpError(400, "Düzenleme bir şarkıya ait olmalı")
        get_folder(folder_id)
        fields["folder_id"] = folder_id
    if "title" in body:
        fields["title"] = validate_text(body, "title", 120)
    if "note" in body:
        fields["note"] = validate_text(body, "note", 2000, required=False)   # None removes it
    if "lyrics_start" in body:
        # The vocal note the lyrics start on in the score view (a wordless hummed intro comes before it).
        start = body["lyrics_start"]
        if start is not None and (not isinstance(start, int) or isinstance(start, bool) or not 0 <= start < 100000):
            raise HttpError(400, "lyrics_start 0 veya pozitif bir tam sayı olmalı")
        fields["lyrics_start"] = start or None
    if "lyrics_layout" in body:
        fields["lyrics_layout"] = validate_lyrics_layout(body["lyrics_layout"])
    if not fields:
        raise HttpError(400, "Değişiklik yok")
    # update_item, not put_item: the GPU agent writes progress to the same item concurrently.
    sets = {k: v for k, v in fields.items() if v is not None}
    removes = [k for k, v in fields.items() if v is None]
    expression = ("SET " + ", ".join(f"#{k} = :{k}" for k in sets)) if sets else ""
    if removes:
        expression += " REMOVE " + ", ".join(f"#{k}" for k in removes)
    kwargs = {"ExpressionAttributeValues": {f":{k}": v for k, v in sets.items()}} if sets else {}
    table.update_item(Key={"id": job_id}, UpdateExpression=expression.strip(),
                      ExpressionAttributeNames={f"#{k}": k for k in fields}, **kwargs)
    return public_job(get_job(job_id))


# ---------------------------------------------------------------- folders & sources

def get_folder(folder_id):
    return get_item(folder_id, FOLDERS, "Şarkı bulunamadı")


def public_folder(folder):
    return {k: folder.get(k) for k in ("id", "name", "created_at")}


def create_folder(body):
    folder = {"id": uuid.uuid4().hex, "owner": FOLDERS, "name": validate_text(body, "name", 80),
              "created_at": now() * 1000}
    table.put_item(Item=folder)
    return public_folder(folder)


def rename_folder(folder_id, body):
    folder = get_folder(folder_id)
    folder["name"] = validate_text(body, "name", 80)
    table.put_item(Item=folder)
    return public_folder(folder)


def delete_folder(folder_id):
    get_folder(folder_id)
    jobs = all_items(OWNER)
    if any(job.get("folder_id") == folder_id for job in jobs):
        raise HttpError(409, "Bu şarkıda düzenlemeler var; önce onları silin veya taşıyın")
    folder_sources = {s["id"] for s in all_items(SOURCES) if s.get("folder_id") == folder_id}
    if any(job.get("source_id") in folder_sources and job.get("status") in ("queued", "running") for job in jobs):
        raise HttpError(409, "Bu şarkının bir bestesini kullanan düzenleme sürüyor; bitmesini bekleyin")
    for source in all_items(SOURCES):
        if source.get("folder_id") == folder_id:
            for key in source_keys(source):
                s3.delete_object(Bucket=BUCKET, Key=key)
            delete_designs(source["id"])
            table.delete_item(Key={"id": source["id"]})
    table.delete_item(Key={"id": folder_id})
    return {"deleted": folder_id}


def public_source(source):
    out = {k: source.get(k) for k in ("id", "folder_id", "name", "created_at", "size")}
    out["style"] = source.get("style") or ""
    out["lyrics"] = source.get("lyrics") or ""
    out["note"] = source.get("note") or ""
    out["copyright"] = bool(source.get("copyright"))
    out["importing"] = bool(source.get("import_pending"))
    out["url"] = None if out["importing"] else presign_get(source["key"])
    if source.get("youtube_id"):
        out["youtube_url"] = f"https://youtu.be/{source['youtube_id']}"
    if source.get("portability_wanted") and out["importing"]:
        out["portability_waiting"] = not source.get("portability_urls")
        out["portability_after"] = int(source["portability_after"]) if source.get("portability_after") else None
    out["recorded"] = bool(source.get("recorded"))
    out["duration"] = int(source["duration"]) if source.get("duration") is not None else None
    out["youtube_upload"] = public_youtube_upload(source)
    out["score_edited"] = bool(source.get("score_key"))
    out["score_updated_at"] = source.get("score_updated_at")
    if source.get("score_key"):
        out["score_url"] = presign_get(source["score_key"])
    if source.get("transcript_key"):
        out["transcript_url"] = presign_get(source["transcript_key"])
    # Every melody extraction, oldest first; the active one is the score the source is edited from.
    out["transcripts"] = [{"id": v["id"], "at": int(v.get("at") or 0), "seconds": int(v["seconds"]) if v.get("seconds") is not None else None,
                           "origin": v.get("origin") or "sheetsage", "url": presign_get(v["key"]),
                           "active": v["key"] == source.get("transcript_key")} for v in transcript_versions(source)]
    out["has_score"] = bool(source.get("score_key") or source.get("transcript_key"))
    for key in ("transcribe_status", "transcribe_message", "transcribe_error", "transcribed_at", "lyrics_layout"):
        out[key] = source.get(key)
    out["tracks"] = source.get("tracks") or []
    out["accompaniments"] = [public_accompaniment(a) for a in accompaniments(source)]
    return out


def accompaniments(source):
    """The source's Magenta accompaniments (eşlik), oldest first."""
    return sorted((source.get("accompaniments") or {}).values(), key=lambda a: int(a.get("at") or 0))


def public_accompaniment(item):
    out = {k: item.get(k) for k in ("id", "prompt", "status", "message", "error")}
    out["roles"] = list(item.get("roles") or [])
    out["at"] = int(item.get("at") or 0)
    out["seconds"] = int(item["seconds"]) if item.get("seconds") is not None else None
    out["files"] = [{"role": f["role"], "url": presign_get(f["key"])} for f in item.get("files") or []]
    return out


def transcript_versions(source):
    """Every melody extraction of a source, oldest first (the worker writes them; see agent.py). A
    source from before versions has its one transcript as version v1."""
    if source.get("transcripts"):
        return list(source["transcripts"])
    if source.get("transcript_key"):
        return [{"id": "v1", "key": source["transcript_key"], "at": source.get("transcribed_at") or 0, "origin": "sheetsage"}]
    return []


def source_keys(source):
    keys = [source[k] for k in ("key", "score_key", "transcript_key") if source.get(k)]
    keys += [f["key"] for a in accompaniments(source) for f in a.get("files") or []]
    return list(dict.fromkeys(keys + [v["key"] for v in transcript_versions(source)]))


def check_score(abc):
    """The corrected score goes to YuE2 as-is: keep it in the native SheetSage2 dialect."""
    if not isinstance(abc, str) or not abc.strip():
        raise HttpError(400, "Nota boş olamaz")
    if len(abc) > 60000:
        raise HttpError(400, "Nota en fazla 60.000 karakter olabilir")
    lines = abc.splitlines()
    if not lines or lines[0].strip() != "X:1" or not any(l.startswith("K:") for l in lines):
        raise HttpError(400, "Geçersiz nota: X:1 ve K: başlıkları gerekli")
    voices = {l.split()[1] for l in lines if l.startswith("V:") and len(l.split()) > 1}
    if voices != {"Vocal", "Ins"}:
        raise HttpError(400, "Geçersiz nota: yalnızca Vocal ve Ins sesleri olmalı")
    if any(l.startswith("w:") or l.startswith("W:") for l in lines):
        raise HttpError(400, "Nota söz satırı (w:) içermemeli; sözler ayrı gönderilir")


def save_source_score(source_id, body):
    """Keep a corrected melody for a source; covers made from it send this score to YuE2."""
    get_item(source_id, SOURCES, "Beste bulunamadı")
    abc = body.get("abc")
    check_score(abc)
    fields = {"score_key": f"sources/{source_id}.score.abc", "score_updated_at": now()}
    s3.put_object(Bucket=BUCKET, Key=fields["score_key"], Body=abc.encode("utf-8"),
                  ContentType="text/plain; charset=utf-8")
    table.update_item(Key={"id": source_id},
                      UpdateExpression="SET " + ", ".join(f"#{k} = :{k}" for k in fields),
                      ExpressionAttributeNames={f"#{k}": k for k in fields},
                      ExpressionAttributeValues={f":{k}": v for k, v in fields.items()})
    return public_source(get_item(source_id, SOURCES, "Beste bulunamadı"))


def has_words(lyrics):
    """Lyrics with something to sing, not only section tags."""
    return any(re.search(r"[^\W\d_]", line) for line in lyrics.splitlines() if not re.fullmatch(r"\s*\[[^\]]*\]\s*", line))


# When the voice model (GAME) joined the melody extraction: a source extracted only before it is
# extracted once more for a cover from the recording.
VOICE_MODEL_SINCE = 1796852520   # 2026-12-09 21:42 UTC


def queue_transcription(source, stop_after=False):
    """A transcription of the source for a cover to be prepared from, unless one is on its way or it
    has a good one: one by the voice model, or any made since the voice model came (when it could
    not run, the box makes SheetSage2's alone, and that is not tried again). The GPU box runs it
    before the covers waiting for it."""
    if source.get("transcribe_status") in ("queued", "running"):
        return
    versions = transcript_versions(source)
    if versions and (any(v.get("origin") == "voice" for v in versions)
                     or int(versions[-1].get("at") or 0) >= VOICE_MODEL_SINCE):
        return
    create_transcription(source["id"], stop_after)


def request_transcription(source_id, body):
    """Queue SheetSage2 melody extraction of a source on its own, without making an arrangement.
    The score is kept on the source (transcript_key) to be edited before anything is generated."""
    source = get_item(source_id, SOURCES, "Beste bulunamadı")
    stop_after = validate_flag(body, "stop_gpu", default=False)
    if source.get("transcribe_status") in ("queued", "running"):
        return {"source": public_source(source), "gpu": describe_gpu()["state"]}
    if source.get("import_pending") and source.get("portability_wanted"):
        # Again from the Google archive, with freshly signed links.
        table.update_item(Key={"id": source_id}, UpdateExpression="SET transcribe_status = :r, transcribe_message = :m "
                          "REMOVE portability_urls, transcribe_error",
                          ExpressionAttributeValues={":r": "running", ":m": "Google arşivi isteniyor"})
        wait_for_archive(source_id)
        return {"source": public_source(get_item(source_id, SOURCES, "Beste bulunamadı")), "gpu": describe_gpu()["state"]}
    create_transcription(source_id, stop_after)
    gpu_state = ensure_gpu(quick=True)
    return {"source": public_source(get_item(source_id, SOURCES, "Beste bulunamadı")), "gpu": gpu_state}


def create_transcription(source_id, stop_after):
    created = now()
    task = {"id": uuid.uuid4().hex, "owner": TASKS, "kind": "transcribe", "source_id": source_id,
            "queue": "q", "status": "queued", "stage": "queued", "message": "Sırada",
            "created_at": created * 1000, "updated_at": created}
    if stop_after:
        task["stop_after"] = True
    table.put_item(Item=task)
    table.update_item(Key={"id": source_id},
                      UpdateExpression="SET transcribe_status = :q, transcribe_message = :m REMOVE transcribe_error",
                      ExpressionAttributeValues={":q": "queued", ":m": "Sırada"})


# Magenta RealTime 3 roles (worker/accompany.py ROLES): what it plays along with the recording.
ACCOMPANY_ROLES = ("bass", "drums", "other", "bass+drums", "bass+other", "drums+other", "bass+drums+other")


def request_accompaniment(source_id, body):
    """Eşlik: queue Magenta RealTime 3 to play the given roles along with the recording, each role a
    separate WAV lined up with it (worker/accompany.py). The recording is not in the output."""
    source = get_item(source_id, SOURCES, "Beste bulunamadı")
    if source.get("import_pending"):
        raise HttpError(409, "Kayıt henüz içe aktarılıyor")
    prompt = validate_text(body, "prompt", 300, required=False)
    if not prompt:
        raise HttpError(400, "Eşlik için stil yazın (örn. acoustic guitar, warm bass, soft drums)")
    roles = body.get("roles")
    if not isinstance(roles, list) or not roles or len(roles) > 3 or len(set(roles)) != len(roles) \
            or not all(r in ACCOMPANY_ROLES for r in roles):
        raise HttpError(400, "roles geçersiz (bass, drums, other ya da birleşimleri; en çok 3)")
    stop_after = validate_flag(body, "stop_gpu", default=False)
    if any(a.get("status") in ("queued", "running") for a in accompaniments(source)):
        raise HttpError(409, "Bu kayıt için bir eşlik zaten sırada; bitmesini bekleyin")
    created = now()
    task_id = uuid.uuid4().hex
    task = {"id": task_id, "owner": TASKS, "kind": "accompany", "source_id": source_id, "prompt": prompt,
            "roles": roles, "queue": "q", "status": "queued", "stage": "queued", "message": "Sırada",
            "created_at": created * 1000, "updated_at": created}
    if stop_after:
        task["stop_after"] = True
    entry = {"id": task_id, "prompt": prompt, "roles": roles, "status": "queued", "message": "Sırada", "at": created}
    table.update_item(Key={"id": source_id}, UpdateExpression="SET accompaniments = if_not_exists(accompaniments, :e)",
                      ExpressionAttributeValues={":e": {}})
    table.update_item(Key={"id": source_id}, UpdateExpression="SET accompaniments.#t = :a",
                      ExpressionAttributeNames={"#t": task_id}, ExpressionAttributeValues={":a": entry})
    table.put_item(Item=task)
    gpu_state = ensure_gpu(quick=True)
    return {"source": public_source(get_item(source_id, SOURCES, "Beste bulunamadı")), "gpu": gpu_state}


def delete_accompaniment(source_id, accompaniment_id):
    source = get_item(source_id, SOURCES, "Beste bulunamadı")
    item = (source.get("accompaniments") or {}).get(accompaniment_id)
    if not item:
        raise HttpError(404, "Eşlik bulunamadı")
    if item.get("status") in ("queued", "running"):
        raise HttpError(409, "Eşlik sürüyor; bitmesini bekleyin")
    for f in item.get("files") or []:
        s3.delete_object(Bucket=BUCKET, Key=f["key"])
    table.update_item(Key={"id": source_id}, UpdateExpression="REMOVE accompaniments.#t",
                      ExpressionAttributeNames={"#t": accompaniment_id})
    return public_source(get_item(source_id, SOURCES, "Beste bulunamadı"))


TRACK_TEXT = {"id": 40, "instrument": 80, "text": 300}


def validate_tracks(tracks):
    """The arrangement tracks drawn in the timeline: which instrument plays how, and in which bars
    (bars = [[from, to], ...], null for the whole song). The browser turns them into style text."""
    if not isinstance(tracks, list) or len(tracks) > 16:
        raise HttpError(400, "tracks geçersiz (en fazla 16 iz)")
    out = []
    for track in tracks:
        if not isinstance(track, dict) or set(track) - {*TRACK_TEXT, "feel", "bars", "lead"}:
            raise HttpError(400, "tracks geçersiz")
        item = {}
        for key, limit in TRACK_TEXT.items():
            value = track.get(key, "")
            if not isinstance(value, str) or len(value) > limit:
                raise HttpError(400, f"iz alanı '{key}' geçersiz")
            item[key] = value.strip()
        feel = track.get("feel", [])
        if not isinstance(feel, list) or len(feel) > 12 or not all(isinstance(f, str) and 0 < len(f) <= 40 for f in feel):
            raise HttpError(400, "iz karakteri geçersiz")
        bars = track.get("bars")
        bar = lambda n: isinstance(n, int) and not isinstance(n, bool) and 0 <= n < 10000
        if bars is not None and (not isinstance(bars, list) or len(bars) > 64 or not all(
                isinstance(r, list) and len(r) == 2 and bar(r[0]) and bar(r[1]) and r[0] <= r[1] for r in bars)):
            raise HttpError(400, "iz ölçüleri geçersiz")
        lead = track.get("lead", False)
        if not isinstance(lead, bool):
            raise HttpError(400, "iz 'lead' true/false olmalı")
        item.update(feel=feel, bars=bars, lead=lead)
        if not item["instrument"]:
            raise HttpError(400, "Her izin bir enstrümanı olmalı")
        out.append(item)
    return out


def reset_source_score(source_id):
    """Back to the transcription: the saved one when there is one, else new covers extract the
    melody from the recording again."""
    source = get_item(source_id, SOURCES, "Beste bulunamadı")
    if source.get("score_key"):
        s3.delete_object(Bucket=BUCKET, Key=source["score_key"])
    table.update_item(Key={"id": source_id}, UpdateExpression="REMOVE score_key, score_updated_at")
    return public_source(get_item(source_id, SOURCES, "Beste bulunamadı"))


def update_source(source_id, body):
    """Save the style and lyrics that belong to a source song, so a new cover can start from them."""
    source = get_item(source_id, SOURCES, "Beste bulunamadı")
    fields = {}
    versions = transcript_versions(source)
    drop_key = None
    if "transcript" in body:
        # Which extraction the source's score comes from.
        chosen = next((v for v in versions if v["id"] == body["transcript"]), None)
        if not chosen:
            raise HttpError(400, "Nota sürümü bulunamadı")
        fields["transcript_key"] = chosen["key"]
    if "delete_transcript" in body:
        doomed = next((v for v in versions if v["id"] == body["delete_transcript"]), None)
        if not doomed:
            raise HttpError(400, "Nota sürümü bulunamadı")
        if doomed["key"] == fields.get("transcript_key", source.get("transcript_key")):
            raise HttpError(400, "Kullanılan sürüm silinemez; önce başka bir sürüme geç")
        fields["transcripts"] = [v for v in versions if v["id"] != doomed["id"]]
        drop_key = doomed["key"]
    if "style" in body:
        fields["style"] = (validate_text(body, "style", 2000, required=False) or "")
    if "lyrics" in body:
        fields["lyrics"] = (validate_text(body, "lyrics", 16000, required=False) or "")
    if "name" in body:
        fields["name"] = validate_text(body, "name", 200)
    if "note" in body:
        fields["note"] = validate_text(body, "note", 2000, required=False)   # None removes it
    if "copyright" in body:
        fields["copyright"] = validate_flag(body, "copyright") or None   # the credit line; False removes it
    if "lyrics_layout" in body:
        # Which note each syllable of the source's lyrics sits on, against the source's score.
        fields["lyrics_layout"] = validate_lyrics_layout(body["lyrics_layout"])
    if "tracks" in body:
        fields["tracks"] = validate_tracks(body["tracks"]) or None
    if not fields:
        raise HttpError(400, "Değişiklik yok")
    sets = {k: v for k, v in fields.items() if v is not None}
    removes = [k for k, v in fields.items() if v is None]
    expression = ("SET " + ", ".join(f"#{k} = :{k}" for k in sets)) if sets else ""
    if removes:
        expression += " REMOVE " + ", ".join(f"#{k}" for k in removes)
    kwargs = {"ExpressionAttributeValues": {f":{k}": v for k, v in sets.items()}} if sets else {}
    table.update_item(Key={"id": source_id}, UpdateExpression=expression.strip(),
                      ExpressionAttributeNames={f"#{k}": k for k in fields}, **kwargs)
    if drop_key:
        s3.delete_object(Bucket=BUCKET, Key=drop_key)
    return public_source(get_item(source_id, SOURCES, "Beste bulunamadı"))


def create_source(folder_id, body):
    """Keep an upload permanently (uploads/ expires after 30 days) as a folder's source song."""
    get_folder(folder_id)
    upload_key = validate_text(body, "upload_key", 200)
    if not re.fullmatch(r"uploads/[0-9a-f]{32}\.[a-z0-9]+", upload_key):
        raise HttpError(400, "Geçersiz dosya anahtarı")
    source_id = uuid.uuid4().hex
    key = f"sources/{source_id}.{upload_key.rsplit('.', 1)[1]}"
    head = check_upload_size(upload_key)
    s3.copy_object(Bucket=BUCKET, Key=key, CopySource={"Bucket": BUCKET, "Key": upload_key},
                   ContentType=head.get("ContentType") or "application/octet-stream", MetadataDirective="REPLACE")
    source = {"id": source_id, "owner": SOURCES, "folder_id": folder_id, "key": key,
              "name": validate_text(body, "name", 200), "size": head["ContentLength"], "created_at": now() * 1000}
    if validate_flag(body, "copyright", default=False):
        source["copyright"] = True
    recorded = validate_flag(body, "recorded", default=False)   # made with the studio's own recorder
    if recorded:
        source["recorded"] = True
        duration = body.get("duration")
        if isinstance(duration, (int, float)) and not isinstance(duration, bool) and 0 < duration < 86400:
            source["duration"] = max(1, round(duration))
    to_youtube = validate_flag(body, "youtube", default=False) and bool(youtube_settings()["connected_at"])
    if to_youtube:
        source["youtube_upload"] = {"status": "queued", "at": now()}
    table.put_item(Item=source)
    if recorded or to_youtube:
        request_publish(source_id)
    return public_source(source)


YOUTUBE_ID = re.compile(r"[A-Za-z0-9_-]{11}")


def youtube_id(url):
    """The video id of a YouTube link (watch, youtu.be, shorts, live, embed), or of a bare id."""
    url = (url or "").strip()
    if YOUTUBE_ID.fullmatch(url):
        return url
    parsed = urllib.parse.urlparse(url if "://" in url else "https://" + url)
    host = (parsed.hostname or "").lower().removeprefix("www.").removeprefix("m.").removeprefix("music.")
    parts = [p for p in parsed.path.split("/") if p]
    if host == "youtu.be":
        candidate = parts[0] if parts else ""
    elif host in ("youtube.com", "youtube-nocookie.com"):
        if parts == ["watch"]:
            candidate = (urllib.parse.parse_qs(parsed.query).get("v") or [""])[0]
        else:
            candidate = parts[1] if len(parts) > 1 and parts[0] in ("shorts", "live", "embed", "v") else ""
    else:
        return None
    return candidate if YOUTUBE_ID.fullmatch(candidate) else None


def create_youtube_source(folder_id, body):
    """A recording from one of the user's YouTube videos (unlisted ones too, by link): the GPU box
    downloads its sound and extracts the melody in one go, so it opens in the editor."""
    get_folder(folder_id)
    video = youtube_id(validate_text(body, "url", 500))
    if not video:
        raise HttpError(400, "Bu bir YouTube video bağlantısı değil (ör. https://youtube.com/shorts/…)")
    source_id = uuid.uuid4().hex
    name = validate_text(body, "name", 200, required=False)
    # The sound's real format is known once downloaded; the worker sets the key then.
    source = {"id": source_id, "owner": SOURCES, "folder_id": folder_id, "key": f"sources/{source_id}.m4a",
              "name": name or f"YouTube {video}", "size": 0, "created_at": now() * 1000,
              "youtube_id": video, "import_pending": True}
    if not name:
        source["name_from_youtube"] = True
    if validate_flag(body, "copyright", default=False):
        source["copyright"] = True
    stop_after = validate_flag(body, "stop_gpu", default=False)
    if validate_flag(body, "portability", default=False):
        # Google Data Portability: the sound comes from a Google archive of the user's videos, which
        # the studio asks for and follows on its own (advance_portability); then the GPU box runs.
        if not youtube_settings()["portability_connected"]:
            raise HttpError(409, "Önce Google arşiv iznini ver (YouTube ayarları)")
        published = validate_text(body, "published_at", 40, required=False)
        try:
            published_at = int(datetime.fromisoformat(published.replace("Z", "+00:00")).timestamp()) if published else now()
        except ValueError:
            raise HttpError(400, "Geçersiz yayın zamanı")
        source.update(portability_wanted=True, published_at=published_at, transcribe_status="running",
                      transcribe_message="Google arşivi isteniyor")
        if stop_after:
            source["stop_after"] = True
        table.put_item(Item=source)
        wait_for_archive(source_id)
        return {"source": public_source(get_item(source_id, SOURCES, "Beste bulunamadı")), "gpu": describe_gpu()["state"]}
    table.put_item(Item=source)
    create_transcription(source_id, stop_after)
    gpu_state = ensure_gpu(quick=True)
    return {"source": public_source(get_item(source_id, SOURCES, "Beste bulunamadı")), "gpu": gpu_state}


# ---------------------------------------------------------------- YouTube videos through Google Data Portability
# The YouTube Data API gives no media, and YouTube refuses downloads from AWS. Google Data Portability
# (the EU "take your data elsewhere" API) does give the user's own uploaded videos, as an archive of
# all of them. The user allows it once (its own consent: Data Portability scopes cannot be asked with
# others), for 30 or 180 days; the refresh token stays in private/ like the channel's. Google prepares
# an archive in minutes to hours and allows one a day, so one archive serves every video uploaded
# before it was asked for; a newer video waits for the next one. The janitor follows the archive and
# hands its signed links to the GPU box, which reads only the chosen video out of it.

PORTABILITY_RESOURCES = ("youtube.unlisted_videos", "youtube.public_videos")
PORTABILITY_SCOPE = "https://www.googleapis.com/auth/dataportability."
PORTABILITY_API = "https://dataportability.googleapis.com/v1/"
PORTABILITY_HOSTS = (".googleapis.com", ".googleusercontent.com", ".usercontent.google.com")
PORTABILITY_FIELDS = ("portability_connected_at", "portability_until", "portability_lost_at", "portability_resources",
                      "portability_state", "portability_state_at", "archive_job", "archive_at", "archive_state",
                      "archive_checked_at", "archive_next_at", "archive_waiting")
ARCHIVE_GAP_SECONDS = 24 * 3600          # Google: one archive a day
ARCHIVE_CHECK_SECONDS = 50               # the janitor's minute, not faster


class PortabilityLost(Exception):
    pass


def start_portability_connection():
    settings = youtube_settings()
    if not settings["client_id"] or not settings["has_secret"]:
        raise HttpError(400, "Önce OAuth istemci kimliğini ve gizli anahtarını kaydet")
    state = secrets.token_urlsafe(24)
    set_youtube_settings({"portability_state": state, "portability_state_at": now()})
    return {"url": "https://accounts.google.com/o/oauth2/v2/auth?" + urllib.parse.urlencode({
        "client_id": settings["client_id"], "redirect_uri": YOUTUBE_REDIRECT, "response_type": "code",
        "scope": " ".join(PORTABILITY_SCOPE + r for r in PORTABILITY_RESOURCES),
        "access_type": "offline", "prompt": "consent", "state": state})}


def finish_portability_connection(code, item):
    oauth = youtube_oauth()
    status, reply = google_json("https://oauth2.googleapis.com/token", form={
        "code": code, "client_id": item.get("client_id") or "", "client_secret": oauth.get("client_secret") or "",
        "redirect_uri": YOUTUBE_REDIRECT, "grant_type": "authorization_code"})
    if status != 200:
        raise HttpError(400, f"Google arşiv iznini tamamlamadı: {reply.get('error_description') or reply.get('error') or status}")
    granted = [r for r in PORTABILITY_RESOURCES if PORTABILITY_SCOPE + r in (reply.get("scope") or "").split()]
    if not granted:
        raise HttpError(400, "Video arşivi izni verilmedi; yeniden dene ve izin kutularını işaretle")
    t = now()
    oauth.update(portability_access_token=reply["access_token"], portability_access_until=t + int(reply.get("expires_in") or 3600) - 60)
    if reply.get("refresh_token"):
        oauth["portability_refresh_token"] = reply["refresh_token"]
    else:
        oauth.pop("portability_refresh_token", None)
    save_youtube_oauth(oauth)
    lasts = reply.get("refresh_token_expires_in")
    fields = {"portability_connected_at": t, "portability_resources": granted}
    if lasts:
        fields["portability_until"] = t + int(lasts)
    set_youtube_settings(fields, ["portability_state", "portability_state_at", "portability_lost_at"]
                         + ([] if lasts else ["portability_until"]))
    advance_portability()
    return youtube_settings()


def disconnect_portability():
    oauth = youtube_oauth()
    token = oauth.pop("portability_refresh_token", None) or oauth.get("portability_access_token")
    oauth.pop("portability_access_token", None)
    oauth.pop("portability_access_until", None)
    if token:
        try:
            google_json("https://oauth2.googleapis.com/revoke", form={"token": token})
        except HttpError as error:
            print("could not revoke the portability token:", error.message)
    save_youtube_oauth(oauth)
    set_youtube_settings({}, ["portability_connected_at", "portability_until", "portability_resources"])
    return youtube_settings()


def portability_token():
    oauth = youtube_oauth()
    if oauth.get("portability_access_token") and int(oauth.get("portability_access_until") or 0) > now():
        return oauth["portability_access_token"]
    if not oauth.get("portability_refresh_token"):
        lose_portability()
    status, reply = google_json("https://oauth2.googleapis.com/token", form={
        "client_id": youtube_settings()["client_id"], "client_secret": oauth.get("client_secret") or "",
        "refresh_token": oauth["portability_refresh_token"], "grant_type": "refresh_token"})
    if status == 200:
        oauth.update(portability_access_token=reply["access_token"], portability_access_until=now() + int(reply.get("expires_in") or 3600) - 60)
        save_youtube_oauth(oauth)
        return reply["access_token"]
    if reply.get("error") == "invalid_grant":
        lose_portability()
    raise HttpError(502, f"Google oturumu yenilenemedi: {reply.get('error_description') or reply.get('error') or status}")


def lose_portability():
    if youtube_settings()["portability_connected"]:
        set_youtube_settings({"portability_lost_at": now()}, ["portability_connected_at"])
    raise PortabilityLost()


def wait_for_archive(source_id):
    table.update_item(Key={"id": YOUTUBE_SETTINGS}, UpdateExpression="ADD archive_waiting :s",
                      ExpressionAttributeValues={":s": {source_id}})
    advance_portability()


def tell_source(source, message, after=None):
    expression = "SET transcribe_message = :m" + (", portability_after = :a" if after else " REMOVE portability_after")
    values = {":m": message, **({":a": after} if after else {})}
    if source.get("transcribe_message") != message or source.get("portability_after") != after:
        table.update_item(Key={"id": source["id"]}, UpdateExpression=expression, ExpressionAttributeValues=values)


def archive_links(job, token):
    """(state, urls) of a Google archive job; the links are signed afresh on every call."""
    status, reply = google_json(f"{PORTABILITY_API}archiveJobs/{urllib.parse.quote(job, safe='')}/portabilityArchiveState", token=token)
    if status in (401, 403):
        lose_portability()
    if status != 200:
        return None, []
    urls = [u for u in reply.get("urls") or [] if isinstance(u, str) and urllib.parse.urlparse(u).scheme == "https"
            and (urllib.parse.urlparse(u).hostname or "").endswith(PORTABILITY_HOSTS)]
    return reply.get("state"), urls


def advance_portability():
    """Move every YouTube import waiting for a Google archive one step: ask for an archive (at most one
    a day), follow it, and once it is ready queue the melody extraction of each video it holds."""
    item = table.get_item(Key={"id": YOUTUBE_SETTINGS}).get("Item") or {}
    waiting = {}
    for source_id in item.get("archive_waiting") or ():
        source = table.get_item(Key={"id": source_id}).get("Item")
        if source and source.get("portability_wanted") and source.get("import_pending") \
                and source.get("transcribe_status") == "running" and not source.get("portability_urls"):
            waiting[source_id] = source
    gone = set(item.get("archive_waiting") or ()) - set(waiting)
    if gone:
        table.update_item(Key={"id": YOUTUBE_SETTINGS}, UpdateExpression="DELETE archive_waiting :s",
                          ExpressionAttributeValues={":s": gone})
    if not waiting:
        return
    t = now()
    job, state, archive_at = item.get("archive_job"), item.get("archive_state"), int(item.get("archive_at") or 0)
    try:
        token = portability_token()
        urls = []
        if job and state == "running":
            if t - int(item.get("archive_checked_at") or 0) < ARCHIVE_CHECK_SECONDS:
                return
            google_state, urls = archive_links(job, token)
            set_youtube_settings({"archive_checked_at": t})
            if google_state == "COMPLETE":
                state = "ready"
                set_youtube_settings({"archive_state": state})
            elif google_state in ("FAILED", "CANCELLED"):
                state = "failed"
                set_youtube_settings({"archive_state": state, "archive_next_at": t})
                for source in [s for s in waiting.values() if s["published_at"] <= archive_at]:
                    fail_portability(source, "Google arşivi hazırlanamadı; yeniden dene")
                    waiting.pop(source["id"])
            else:
                minutes = max(1, (t - archive_at) // 60)
                for source in waiting.values():
                    tell_source(source, f"Google arşivi hazırlıyor ({minutes} dakikadır; birkaç saat sürebilir)")
                return
        if state == "ready":
            covered = [s for s in waiting.values() if int(s.get("published_at") or t) <= archive_at]
            if covered and not urls:
                google_state, urls = archive_links(job, token)
                if google_state != "COMPLETE":
                    # The archive is gone at Google: ask for a new one.
                    set_youtube_settings({"archive_state": "expired"})
                    state, covered = "expired", []
            for source in covered:
                if urls:
                    take_from_archive(source, urls)
                else:
                    fail_portability(source, "Google arşivi boş geldi; video liste dışı ya da herkese açık mı?")
                waiting.pop(source["id"])
        if not waiting:
            return
        next_at = max(archive_at + ARCHIVE_GAP_SECONDS if state != "failed" else 0, int(item.get("archive_next_at") or 0))
        if t < next_at:
            for source in waiting.values():
                tell_source(source, "Bu video son Google arşivinden sonra yüklenmiş; Google günde bir arşiv veriyor, "
                                    "sıradaki arşiv istenecek", after=next_at)
            return
        status, reply = google_json(PORTABILITY_API + "portabilityArchive:initiate", token=token, json_body={
            "resources": list(item.get("portability_resources") or PORTABILITY_RESOURCES)})
        if status == 200 and reply.get("archiveJobId"):
            set_youtube_settings({"archive_job": reply["archiveJobId"], "archive_at": t, "archive_state": "running",
                                  "archive_checked_at": t}, ["archive_next_at"])
            for source in waiting.values():
                tell_source(source, "Google arşivi hazırlıyor (birkaç dakika ile birkaç saat sürebilir)")
            return
        if status in (401, 403) and (reply.get("error") or {}).get("status") != "FAILED_PRECONDITION":
            lose_portability()
        message = (reply.get("error") or {}).get("message") or str(status)
        print("portability initiate failed:", status, message)
        retry = t + (3600 if status in (400, 429) else 600)
        set_youtube_settings({"archive_next_at": retry})
        for source in waiting.values():
            tell_source(source, f"Google yeni arşivi şimdilik vermedi ({message[:120]}); yeniden denenecek", after=retry)
    except PortabilityLost:
        for source in waiting.values():
            tell_source(source, "Google arşiv izni bitti; YouTube ayarlarından yeniden izin ver, kaldığı yerden sürer")


def fail_portability(source, message):
    table.update_item(Key={"id": source["id"]}, UpdateExpression="SET transcribe_status = :f, transcribe_error = :e REMOVE portability_after",
                      ExpressionAttributeValues={":f": "failed", ":e": message})


def take_from_archive(source, urls):
    table.update_item(Key={"id": source["id"]}, UpdateExpression="SET portability_urls = :u REMOVE portability_after",
                      ExpressionAttributeValues={":u": urls})
    create_transcription(source["id"], bool(source.get("stop_after")))
    ensure_gpu(quick=True)


# ---------------------------------------------------------------- YouTube account
# A pasted link: the GPU box downloads with yt-dlp, signed in with the YouTube cookies the user uploads
# once (YouTube refuses AWS addresses without them). "Videolarım" lists the connected channel's uploads
# (list_youtube_videos) and takes the picked one through Google Data Portability, without cookies.

YOUTUBE_SETTINGS = "__youtube__"
YOUTUBE_COOKIES = "private/youtube-cookies.txt"   # outside web/: never served by CloudFront
GOOGLE_CLIENT_ID = re.compile(r"[0-9]+-[0-9a-z]+\.apps\.googleusercontent\.com")
SIGNED_IN_COOKIES = ("SAPISID", "__Secure-3PAPISID", "__Secure-1PSID", "__Secure-3PSID", "LOGIN_INFO", "SID")


def youtube_settings():
    item = table.get_item(Key={"id": YOUTUBE_SETTINGS}).get("Item") or {}
    return {"client_id": item.get("client_id") or "", "cookies_at": item.get("cookies_at"),
            "cookies_count": item.get("cookies_count"), "cookies_failed_at": item.get("cookies_failed_at"), "cookies_ok_at": item.get("cookies_ok_at"),
            "has_secret": bool(item.get("secret_at")), "connected_at": item.get("connected_at"), "channel": item.get("channel") or "",
            "connection_lost_at": item.get("connection_lost_at"), "redirect_uri": YOUTUBE_REDIRECT,
            "portability_connected": bool(item.get("portability_connected_at")), "portability_until": item.get("portability_until"),
            "portability_lost_at": item.get("portability_lost_at"), "archive_at": item.get("archive_at"),
            "archive_state": item.get("archive_state")}


def set_youtube_settings(fields, removes=()):
    expression = ""
    if fields:
        expression = "SET " + ", ".join(f"#{k} = :{k}" for k in fields)
    if removes:
        expression += " REMOVE " + ", ".join(f"#{k}" for k in removes)
    kwargs = {"ExpressionAttributeValues": {f":{k}": v for k, v in fields.items()}} if fields else {}
    table.update_item(Key={"id": YOUTUBE_SETTINGS}, UpdateExpression=expression.strip(),
                      ExpressionAttributeNames={f"#{k}": k for k in [*fields, *removes]}, **kwargs)


def update_youtube_settings(body):
    """The Google OAuth client: its id, and its secret (needed only for uploading)."""
    before = youtube_settings()["client_id"]
    if "client_id" in body:
        client_id = validate_text(body, "client_id", 200, required=False)
        if client_id and not GOOGLE_CLIENT_ID.fullmatch(client_id):
            raise HttpError(400, "Geçersiz OAuth istemci kimliği (…apps.googleusercontent.com ile biter)")
        if (client_id or "") != before:
            # The secret and the connection belong to the old client.
            s3.delete_object(Bucket=BUCKET, Key=YOUTUBE_OAUTH)
            set_youtube_settings({"client_id": client_id} if client_id else {},
                                 ["secret_at", *CONNECTION_FIELDS, *PORTABILITY_FIELDS] + ([] if client_id else ["client_id"]))
    secret = validate_text(body, "client_secret", 200, required=False)
    if secret:
        if not re.fullmatch(r"[A-Za-z0-9_-]{16,}", secret):
            raise HttpError(400, "Geçersiz istemci gizli anahtarı (GOCSPX-… ile başlar)")
        save_youtube_oauth({**youtube_oauth(), "client_secret": secret})
        set_youtube_settings({"secret_at": now()})
    return youtube_settings()


# ---------------------------------------------------------------- YouTube upload
# The user connects their channel once (OAuth authorization code, offline access). The client secret
# and the refresh token stay in private/, like the cookies; the browser never sees them again. A
# recording to upload is handed to the yue-publish Lambda (publish/publish.py) by writing
# publish/<source id>, which S3 delivers to it: the API's role may not invoke functions itself.

YOUTUBE_OAUTH = "private/youtube-oauth.json"      # {client_secret, refresh_token}
YOUTUBE_REDIRECT = "https://studio.serkanify.com/"
YOUTUBE_UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload"
YOUTUBE_READ_SCOPE = "https://www.googleapis.com/auth/youtube.readonly"   # to show which channel it is
CONNECTION_FIELDS = ("connected_at", "channel", "connection_lost_at", "oauth_state", "oauth_state_at")
OAUTH_STATE_SECONDS = 15 * 60
PUBLISH_PREFIX = "publish/"
STALE_PUBLISH_SECONDS = 16 * 60                   # the publish Lambda lives at most 15 minutes


def youtube_oauth():
    try:
        return json.loads(s3.get_object(Bucket=BUCKET, Key=YOUTUBE_OAUTH)["Body"].read())
    except ClientError as error:
        # Without s3:ListBucket a missing object answers AccessDenied.
        if error.response["Error"]["Code"] not in ("NoSuchKey", "AccessDenied"):
            raise
        return {}


def save_youtube_oauth(data):
    s3.put_object(Bucket=BUCKET, Key=YOUTUBE_OAUTH, Body=json.dumps(data).encode("utf-8"),
                  ContentType="application/json", ServerSideEncryption="AES256")


def google_json(url, form=None, token=None, json_body=None):
    """(status, body) of a Google API call: a form POST, a JSON POST, or a GET with an access token."""
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    data = urllib.parse.urlencode(form).encode() if form is not None else None
    if json_body is not None:
        data, headers["Content-Type"] = json.dumps(json_body).encode(), "application/json"
    request = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=15) as reply:
            return reply.status, json.loads(reply.read() or b"{}")
    except urllib.error.HTTPError as error:
        try:
            body = json.loads(error.read())
        except ValueError:
            body = {}
        return error.code, body if isinstance(body, dict) else {}
    except OSError:
        raise HttpError(502, "Google'a ulaşılamadı, tekrar dene")


def start_youtube_connection():
    """The Google consent page to send the browser to. It comes back to the studio with a code."""
    settings = youtube_settings()
    if not settings["client_id"] or not settings["has_secret"]:
        raise HttpError(400, "Önce OAuth istemci kimliğini ve gizli anahtarını kaydet")
    state = secrets.token_urlsafe(24)
    set_youtube_settings({"oauth_state": state, "oauth_state_at": now()})
    return {"url": "https://accounts.google.com/o/oauth2/v2/auth?" + urllib.parse.urlencode({
        "client_id": settings["client_id"], "redirect_uri": YOUTUBE_REDIRECT, "response_type": "code",
        "scope": f"{YOUTUBE_UPLOAD_SCOPE} {YOUTUBE_READ_SCOPE}", "access_type": "offline", "prompt": "consent", "state": state})}


def finish_youtube_connection(body):
    code, state = validate_text(body, "code", 2000), validate_text(body, "state", 200)
    item = table.get_item(Key={"id": YOUTUBE_SETTINGS}).get("Item") or {}
    if item.get("portability_state") and hmac.compare_digest(state.encode(), item["portability_state"].encode()):
        if now() - int(item.get("portability_state_at") or 0) > OAUTH_STATE_SECONDS:
            raise HttpError(400, "Google arşiv izni isteğinin süresi geçti; yeniden dene")
        set_youtube_settings({}, ["portability_state", "portability_state_at"])
        return finish_portability_connection(code, item)
    if not item.get("oauth_state") or not hmac.compare_digest(state.encode(), item["oauth_state"].encode()) \
            or now() - int(item.get("oauth_state_at") or 0) > OAUTH_STATE_SECONDS:
        raise HttpError(400, "YouTube bağlantı isteğinin süresi geçti; yeniden bağla")
    set_youtube_settings({}, ["oauth_state", "oauth_state_at"])
    oauth = youtube_oauth()
    status, reply = google_json("https://oauth2.googleapis.com/token", form={
        "code": code, "client_id": item.get("client_id") or "", "client_secret": oauth.get("client_secret") or "",
        "redirect_uri": YOUTUBE_REDIRECT, "grant_type": "authorization_code"})
    if status != 200:
        if reply.get("error") == "invalid_client":
            raise HttpError(400, "Google istemci gizli anahtarını kabul etmedi; anahtarı yeniden kopyalayıp kaydet")
        raise HttpError(400, f"Google bağlantıyı tamamlamadı: {reply.get('error_description') or reply.get('error') or status}")
    if YOUTUBE_UPLOAD_SCOPE not in (reply.get("scope") or "").split():
        raise HttpError(400, "Video yükleme izni verilmedi; yeniden bağlanıp izin kutularını işaretle")
    if not reply.get("refresh_token"):
        raise HttpError(400, "Google kalıcı izin vermedi; yeniden bağla")
    channel = ""
    if YOUTUBE_READ_SCOPE in reply["scope"].split():
        status, channels = google_json("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", token=reply["access_token"])
        if status == 200 and not channels.get("items"):
            raise HttpError(400, "Bu Google hesabında YouTube kanalı yok; kanalının olduğu hesabı seç")
        if status == 200:
            channel = channels["items"][0]["snippet"]["title"]
    save_youtube_oauth({**oauth, "refresh_token": reply["refresh_token"]})
    set_youtube_settings({"connected_at": now(), "channel": channel}, ["connection_lost_at"])
    return youtube_settings()


def disconnect_youtube():
    oauth = youtube_oauth()
    token = oauth.pop("refresh_token", None)
    if token:
        try:
            google_json("https://oauth2.googleapis.com/revoke", form={"token": token})
        except HttpError as error:
            print("could not revoke the YouTube token:", error.message)
        save_youtube_oauth(oauth)
    set_youtube_settings({}, CONNECTION_FIELDS)
    return youtube_settings()


def youtube_access_token():
    """A fresh access token for the connected channel (used by the publish Lambda)."""
    oauth = youtube_oauth()
    if not oauth.get("refresh_token"):
        raise HttpError(409, "YouTube hesabı bağlı değil")
    status, reply = google_json("https://oauth2.googleapis.com/token", form={
        "client_id": youtube_settings()["client_id"], "client_secret": oauth.get("client_secret") or "",
        "refresh_token": oauth["refresh_token"], "grant_type": "refresh_token"})
    if status == 200:
        return reply["access_token"]
    if reply.get("error") == "invalid_grant":
        set_youtube_settings({"connection_lost_at": now()}, ["connected_at"])
        raise HttpError(409, "YouTube bağlantısı düşmüş; YouTube ayarlarından yeniden bağla")
    raise HttpError(502, f"Google oturumu yenilenemedi: {reply.get('error_description') or reply.get('error') or status}")


def list_youtube_videos(event):
    """One page of the connected channel's uploads (unlisted ones too), newest first."""
    token = youtube_access_token()
    page = ((event.get("queryStringParameters") or {}).get("page") or "")[:200]
    status, channels = google_json("https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true", token=token)
    if status != 200 or not channels.get("items"):
        raise HttpError(502 if status != 200 else 400, "YouTube kanalı okunamadı" if status != 200 else "Bu Google hesabında YouTube kanalı yok")
    uploads = channels["items"][0]["contentDetails"]["relatedPlaylists"]["uploads"]
    query = {"part": "snippet,status", "playlistId": uploads, "maxResults": "50", **({"pageToken": page} if page else {})}
    status, reply = google_json("https://www.googleapis.com/youtube/v3/playlistItems?" + urllib.parse.urlencode(query), token=token)
    if status != 200:
        raise HttpError(502, f"YouTube listesi okunamadı: {(reply.get('error') or {}).get('message') or status}")
    videos = []
    for entry in reply.get("items") or []:
        snip = entry.get("snippet") or {}
        thumbs = snip.get("thumbnails") or {}
        videos.append({"id": (snip.get("resourceId") or {}).get("videoId"), "title": snip.get("title") or "",
                       "published_at": snip.get("publishedAt") or "", "privacy": (entry.get("status") or {}).get("privacyStatus"),
                       "thumbnail": (thumbs.get("medium") or thumbs.get("default") or {}).get("url") or ""})
    return {"videos": [v for v in videos if v["id"]], "next": reply.get("nextPageToken")}


def request_publish(source_id):
    s3.put_object(Bucket=BUCKET, Key=PUBLISH_PREFIX + source_id, Body=b"")


def publishing(source):
    upload = source.get("youtube_upload") or {}
    return upload.get("status") in ("queued", "running") and now() - int(upload.get("at") or 0) <= STALE_PUBLISH_SECONDS


def public_youtube_upload(source):
    upload = source.get("youtube_upload")
    if not upload:
        return None
    if upload["status"] in ("queued", "running") and not publishing(source):
        return {"status": "failed", "error": "Yükleme zaman aşımına uğradı; YouTube'da yoksa tekrar dene"}
    out = {k: upload.get(k) for k in ("status", "error", "privacy")}
    if upload.get("video_id"):
        out["url"] = f"https://youtu.be/{upload['video_id']}"
    return out


def upload_source_to_youtube(source_id):
    """Queue a recording for the user's channel, as an unlisted video."""
    source = get_item(source_id, SOURCES, "Beste bulunamadı")
    if source.get("import_pending"):
        raise HttpError(409, "Bu kaydın sesi henüz alınmadı")
    if not youtube_settings()["connected_at"]:
        raise HttpError(409, "Önce YouTube hesabını bağla")
    if (source.get("youtube_upload") or {}).get("status") == "succeeded":
        raise HttpError(409, "Bu kayıt zaten YouTube'da")
    if not publishing(source):
        table.update_item(Key={"id": source_id}, UpdateExpression="SET youtube_upload = :u", ConditionExpression="attribute_exists(id)",
                          ExpressionAttributeValues={":u": {"status": "queued", "at": now()}})
        request_publish(source_id)
    return public_source(get_item(source_id, SOURCES, "Beste bulunamadı"))


def check_cookies(text):
    """A cookies.txt in the Netscape format browsers' exporters write, with YouTube's sign-in cookies.
    Only the youtube.com / google.com lines are kept. Returns (text, count)."""
    if not isinstance(text, str) or not text.strip():
        raise HttpError(400, "Çerez dosyası boş")
    if len(text) > 200_000:
        raise HttpError(400, "Çerez dosyası çok büyük (en fazla 200 KB)")
    kept, names = [], set()
    for line in text.splitlines():
        fields = line.split("\t")
        if len(fields) != 7:
            continue
        domain = fields[0].removeprefix("#HttpOnly_").lstrip(".").lower()
        if domain.endswith("youtube.com") or domain.endswith("google.com"):
            kept.append(line.strip("\r"))
            names.add(fields[5])
    if not kept:
        raise HttpError(400, "Bu bir cookies.txt (Netscape biçimi) değil ya da içinde YouTube çerezi yok")
    if not names & set(SIGNED_IN_COOKIES):
        raise HttpError(400, "Çerezlerde YouTube oturumu yok; çerezleri YouTube'a giriş yapmışken dışa aktar")
    return "# Netscape HTTP Cookie File\n" + "\n".join(kept) + "\n", len(kept)


def save_youtube_cookies(body):
    text, count = check_cookies(body.get("text"))
    s3.put_object(Bucket=BUCKET, Key=YOUTUBE_COOKIES, Body=text.encode("utf-8"), ContentType="text/plain",
                  ServerSideEncryption="AES256")
    set_youtube_settings({"cookies_at": now(), "cookies_count": count}, ["cookies_failed_at", "cookies_ok_at"])
    return youtube_settings()


def delete_youtube_cookies():
    s3.delete_object(Bucket=BUCKET, Key=YOUTUBE_COOKIES)
    set_youtube_settings({}, ["cookies_at", "cookies_count", "cookies_failed_at", "cookies_ok_at"])
    return youtube_settings()


def delete_source(source_id):
    source = get_item(source_id, SOURCES, "Beste bulunamadı")
    if any(job.get("source_id") == source_id and job.get("status") in ("queued", "running") for job in all_items(OWNER)):
        raise HttpError(409, "Bu besteyi kullanan bir düzenleme sürüyor; bitmesini bekleyin veya iptal edin")
    for key in source_keys(source):
        s3.delete_object(Bucket=BUCKET, Key=key)
    delete_designs(source_id)
    table.delete_item(Key={"id": source_id})
    return {"deleted": source_id}


def library():
    sources = all_items(SOURCES)
    designs = all_items(DESIGNS)
    designs += seed_designs(sources, designs)
    return {"folders": [public_folder(f) for f in all_items(FOLDERS)],
            "sources": [public_source(s) for s in sources],
            "designs": [public_design(d) for d in designs],
            "jobs": [public_job(j) for j in all_items(OWNER)]}


# ---------------------------------------------------------------- eser tasarımları (designs)
# A source (the recording) keeps its melody extractions; what a cover is made from is one of its
# designs: a score of its own with the lyrics laid on it and the instrument tracks, under a name.
# A source can have several (a short version, another chorus …); each is edited on its own.

def public_design(design):
    out = {k: design.get(k) for k in ("id", "source_id", "folder_id", "name", "origin", "created_at", "updated_at")}
    out["lyrics"] = design.get("lyrics") or ""
    out["lyrics_layout"] = design.get("lyrics_layout")
    out["tracks"] = design.get("tracks") or []
    # The accompaniment: "chords" (YuE2 plays to the score's chords, cot=full) or "free" (they are
    # left out and YuE2 makes its own, cot=melody); None = chords when the score has any (designs from
    # before "free" became the default for new ones keep that meaning).
    out["harmony"] = design.get("harmony")
    out["score_url"] = presign_get(design["score_key"])
    out["score_download"] = presign_get(design["score_key"], safe_filename(design.get("name"), "abc"))
    return out


def design_key(source_id, design_id):
    return f"sources/{source_id}.designs/{design_id}.abc"


def put_design(source, name, origin, abc=None, copy_from=None, lyrics="", layout=None, tracks=None, design_id=None, only_new=False,
               harmony=None):
    """A new design of `source` with the score `abc` (or the S3 object `copy_from`)."""
    design_id = design_id or uuid.uuid4().hex
    key = design_key(source["id"], design_id)
    if abc is not None:
        s3.put_object(Bucket=BUCKET, Key=key, Body=abc.encode("utf-8"), ContentType="text/plain; charset=utf-8")
    else:
        s3.copy_object(Bucket=BUCKET, Key=key, CopySource={"Bucket": BUCKET, "Key": copy_from},
                       ContentType="text/plain; charset=utf-8", MetadataDirective="REPLACE")
    t = now()
    design = {"id": design_id, "owner": DESIGNS, "source_id": source["id"], "folder_id": source.get("folder_id"),
              "name": name, "origin": origin, "score_key": key, "lyrics": lyrics or "", "created_at": t * 1000, "updated_at": t}
    if layout:
        design["lyrics_layout"] = layout
    if tracks:
        design["tracks"] = tracks
    if harmony:
        design["harmony"] = harmony
    try:
        table.put_item(Item=design, **({"ConditionExpression": "attribute_not_exists(id)"} if only_new else {}))
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return None
    return design


def seed_designs(sources, designs):
    """A source with a score and no design yet (from before designs, or just extracted) gets its
    first one from what it has: the corrected score, else the active extraction, with the source's
    lyrics, layout and tracks. Only once per source, so deleting every design is respected."""
    made = []
    have = {d.get("source_id") for d in designs}
    for source in sources:
        score = source.get("score_key") or source.get("transcript_key")
        if not score or source["id"] in have or source.get("designs_seeded"):
            continue
        design_id = hashlib.md5(f"{source['id']}:first-design".encode()).hexdigest()
        origin = "bestenin düzeltilmiş notası" if source.get("score_key") else "melodi çıkarmasından"
        design = put_design(source, "Eser tasarımı 1", origin, copy_from=score, lyrics=source.get("lyrics") or "",
                            layout=source.get("lyrics_layout"), tracks=source.get("tracks"), design_id=design_id, only_new=True,
                            harmony="free")
        try:
            table.update_item(Key={"id": source["id"]}, ConditionExpression="attribute_exists(id)",
                              UpdateExpression="SET designs_seeded = :y", ExpressionAttributeValues={":y": True})
        except ClientError as error:
            if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
        source["designs_seeded"] = True
        if design:
            made.append(design)
    return made


def design_fields(body):
    fields = {}
    if "name" in body:
        fields["name"] = validate_text(body, "name", 80)
    if "lyrics" in body:
        fields["lyrics"] = validate_text(body, "lyrics", 16000, required=False) or ""
    if "lyrics_layout" in body:
        fields["lyrics_layout"] = validate_lyrics_layout(body["lyrics_layout"])
    if "tracks" in body:
        fields["tracks"] = validate_tracks(body["tracks"]) or None
    if "harmony" in body:
        if body["harmony"] not in ("chords", "free", None):
            raise HttpError(400, "harmony chords ya da free olmalı")
        fields["harmony"] = body["harmony"]
    return fields


def create_design(source_id, body):
    """A new design of a source: from one of its melody extractions (`transcript`: version id), as a
    copy of another design (`copy`: design id), or from a score the browser sends (`abc`). A new
    design starts without chords ("free", YuE2's guide recommends melody-only for a new style); a
    copy keeps its source's accompaniment and a score from the browser may say its own."""
    source = get_item(source_id, SOURCES, "Beste bulunamadı")
    if sum(1 for d in all_items(DESIGNS) if d.get("source_id") == source_id) >= MAX_DESIGNS:
        raise HttpError(400, f"Bir bestenin en fazla {MAX_DESIGNS} eser tasarımı olabilir")
    fields = design_fields(body)
    name = fields.get("name") or "Yeni eser tasarımı"
    if body.get("copy"):
        other = get_item(validate_text(body, "copy", 32), DESIGNS, "Kopyalanacak eser tasarımı bulunamadı")
        if other.get("source_id") != source_id:
            raise HttpError(400, "Eser tasarımı bu besteye ait değil")
        design = put_design(source, name, f"«{other['name']}» kopyası", copy_from=other["score_key"],
                            lyrics=other.get("lyrics") or "", layout=other.get("lyrics_layout"), tracks=other.get("tracks"),
                            harmony=other.get("harmony"))
    elif body.get("abc") is not None:
        check_score(body["abc"])
        design = put_design(source, name, validate_text(body, "origin", 200, required=False) or "zaman çizgisinden",
                            abc=body["abc"], lyrics=fields.get("lyrics", ""), layout=fields.get("lyrics_layout"), tracks=fields.get("tracks"),
                            harmony=fields["harmony"] if "harmony" in fields else "free")
    else:
        versions = transcript_versions(source)
        chosen = next((v for v in versions if v["id"] == body.get("transcript")), None) if body.get("transcript") else \
            next((v for v in versions if v["key"] == source.get("transcript_key")), None)
        if not chosen:
            raise HttpError(400, "Önce bestenin melodisi notaya çıkarılmalı")
        k = versions.index(chosen) + 1
        design = put_design(source, name, f"melodi çıkarması v{k}", copy_from=chosen["key"],
                            lyrics=fields.get("lyrics", source.get("lyrics") or ""), tracks=fields.get("tracks"), harmony="free")
    return public_design(design)


def update_design(design_id, body):
    design = get_item(design_id, DESIGNS, "Eser tasarımı bulunamadı")
    fields = design_fields(body)
    if body.get("abc") is not None:
        check_score(body["abc"])
        s3.put_object(Bucket=BUCKET, Key=design["score_key"], Body=body["abc"].encode("utf-8"),
                      ContentType="text/plain; charset=utf-8")
    elif not fields:
        raise HttpError(400, "Değişiklik yok")
    fields["updated_at"] = now()
    sets = {k: v for k, v in fields.items() if v is not None}
    removes = [k for k, v in fields.items() if v is None]
    expression = "SET " + ", ".join(f"#{k} = :{k}" for k in sets)
    if removes:
        expression += " REMOVE " + ", ".join(f"#{k}" for k in removes)
    table.update_item(Key={"id": design_id}, UpdateExpression=expression,
                      ExpressionAttributeNames={f"#{k}": k for k in fields},
                      ExpressionAttributeValues={f":{k}": v for k, v in sets.items()})
    return public_design(get_item(design_id, DESIGNS, "Eser tasarımı bulunamadı"))


def delete_design(design_id):
    """Covers made from it keep their own copy of the score."""
    design = get_item(design_id, DESIGNS, "Eser tasarımı bulunamadı")
    s3.delete_object(Bucket=BUCKET, Key=design["score_key"])
    table.delete_item(Key={"id": design_id})
    return {"deleted": design_id}


def delete_designs(source_id):
    for design in all_items(DESIGNS):
        if design.get("source_id") == source_id:
            s3.delete_object(Bucket=BUCKET, Key=design["score_key"])
            table.delete_item(Key={"id": design["id"]})


# ---------------------------------------------------------------- style sets

def public_style(item):
    return {k: item.get(k) for k in ("id", "name", "style", "created_at")}


def create_style(body):
    item = {"id": uuid.uuid4().hex, "owner": STYLES, "name": validate_text(body, "name", 80),
            "style": validate_text(body, "style", 2000), "created_at": now() * 1000}
    table.put_item(Item=item)
    return public_style(item)


def delete_style(style_id):
    get_item(style_id, STYLES, "Stil seti bulunamadı")
    table.delete_item(Key={"id": style_id})
    return {"deleted": style_id}


def status():
    gpu = describe_gpu()
    worker = get_worker()
    queue = queued_jobs()
    return {
        "gpu": gpu,
        "worker": {k: worker.get(k) for k in ("state", "message", "heartbeat_at", "last_activity_at",
                                              "boot_seconds", "load_seconds", "instance_type", "requested_type",
                                              "no_capacity_since", "last_capacity_try_at", "ace_ready", "mrt_ready", "engine")},
        "queued": len(queue),
        "idle_minutes": IDLE_MINUTES,
        "now": now(),
    }


ROUTES = [
    ("POST", r"/api/login", lambda e, m: {"ok": True}),
    ("GET", r"/api/status", lambda e, m: status()),
    ("POST", r"/api/uploads", lambda e, m: create_upload(parse_body(e))),
    ("POST", r"/api/jobs", lambda e, m: create_jobs(parse_body(e))),
    ("GET", r"/api/jobs", lambda e, m: {"jobs": [public_job(j) for j in recent_jobs()]}),
    ("GET", r"/api/library", lambda e, m: library()),
    ("PATCH", r"/api/jobs/([0-9a-f]{32})", lambda e, m: update_job_fields(m.group(1), parse_body(e))),
    ("POST", r"/api/folders", lambda e, m: create_folder(parse_body(e))),
    ("PATCH", r"/api/folders/([0-9a-f]{32})", lambda e, m: rename_folder(m.group(1), parse_body(e))),
    ("DELETE", r"/api/folders/([0-9a-f]{32})", lambda e, m: delete_folder(m.group(1))),
    ("POST", r"/api/folders/([0-9a-f]{32})/sources", lambda e, m: create_source(m.group(1), parse_body(e))),
    ("POST", r"/api/folders/([0-9a-f]{32})/youtube", lambda e, m: create_youtube_source(m.group(1), parse_body(e))),
    ("POST", r"/api/youtube/portability", lambda e, m: start_portability_connection()),
    ("DELETE", r"/api/youtube/portability", lambda e, m: disconnect_portability()),
    ("GET", r"/api/youtube/videos", lambda e, m: list_youtube_videos(e)),
    ("GET", r"/api/youtube", lambda e, m: youtube_settings()),
    ("PATCH", r"/api/youtube", lambda e, m: update_youtube_settings(parse_body(e))),
    ("POST", r"/api/youtube/connect", lambda e, m: start_youtube_connection()),
    ("POST", r"/api/youtube/callback", lambda e, m: finish_youtube_connection(parse_body(e))),
    ("DELETE", r"/api/youtube/connect", lambda e, m: disconnect_youtube()),
    ("POST", r"/api/sources/([0-9a-f]{32})/youtube", lambda e, m: upload_source_to_youtube(m.group(1))),
    ("PUT", r"/api/youtube/cookies", lambda e, m: save_youtube_cookies(parse_body(e))),
    ("DELETE", r"/api/youtube/cookies", lambda e, m: delete_youtube_cookies()),
    ("PATCH", r"/api/sources/([0-9a-f]{32})", lambda e, m: update_source(m.group(1), parse_body(e))),
    ("DELETE", r"/api/sources/([0-9a-f]{32})", lambda e, m: delete_source(m.group(1))),
    ("PUT", r"/api/sources/([0-9a-f]{32})/score", lambda e, m: save_source_score(m.group(1), parse_body(e))),
    ("DELETE", r"/api/sources/([0-9a-f]{32})/score", lambda e, m: reset_source_score(m.group(1))),
    ("POST", r"/api/sources/([0-9a-f]{32})/designs", lambda e, m: create_design(m.group(1), parse_body(e))),
    ("PATCH", r"/api/designs/([0-9a-f]{32})", lambda e, m: update_design(m.group(1), parse_body(e))),
    ("DELETE", r"/api/designs/([0-9a-f]{32})", lambda e, m: delete_design(m.group(1))),
    ("POST", r"/api/sources/([0-9a-f]{32})/transcribe", lambda e, m: request_transcription(m.group(1), parse_body(e))),
    ("POST", r"/api/sources/([0-9a-f]{32})/accompany", lambda e, m: request_accompaniment(m.group(1), parse_body(e))),
    ("DELETE", r"/api/sources/([0-9a-f]{32})/accompany/([0-9a-f]{32})", lambda e, m: delete_accompaniment(m.group(1), m.group(2))),
    ("GET", r"/api/styles", lambda e, m: {"styles": [public_style(i) for i in all_items(STYLES)]}),
    ("POST", r"/api/styles", lambda e, m: create_style(parse_body(e))),
    ("DELETE", r"/api/styles/([0-9a-f]{32})", lambda e, m: delete_style(m.group(1))),
    ("GET", r"/api/jobs/([0-9a-f]{32})", lambda e, m: public_job(get_job(m.group(1)))),
    ("POST", r"/api/jobs/([0-9a-f]{32})/cancel", lambda e, m: cancel_job(m.group(1))),
    ("POST", r"/api/jobs/([0-9a-f]{32})/stems", lambda e, m: request_stems(m.group(1))),
    ("DELETE", r"/api/jobs/([0-9a-f]{32})", lambda e, m: delete_job(m.group(1))),
    ("POST", r"/api/gpu/start", lambda e, m: {"gpu": ensure_gpu(quick=True)}),
    ("POST", r"/api/gpu/stop", lambda e, m: {"stopped": stop_gpu("Kullanıcı tarafından durduruldu")}),
]


def api(event, context):
    method = event["requestContext"]["http"]["method"]
    path = event.get("rawPath", "/")
    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    if path == "/api/health":
        return response(200, {"ok": True})
    try:
        for route_method, pattern, handler in ROUTES:
            match = re.fullmatch(pattern, path)
            if match and method == route_method:
                authorize(headers)
                return response(200, handler(event, match))
        raise HttpError(404, "Bulunamadı")
    except HttpError as error:
        return response(error.status, {"error": error.message})
    except ClientError as error:
        print("aws error", error)
        return response(502, {"error": error.response["Error"].get("Message", "AWS hatası")})


# ---------------------------------------------------------------- janitor

def fail_transcription(source_id, message):
    try:
        table.update_item(Key={"id": source_id}, ConditionExpression="attribute_exists(id)",
                          UpdateExpression="SET transcribe_status = :f, transcribe_error = :e",
                          ExpressionAttributeValues={":f": "failed", ":e": message})
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise


def fail_accompaniment(source_id, task_id, message):
    try:
        table.update_item(Key={"id": source_id}, ConditionExpression="attribute_exists(accompaniments.#t)",
                          UpdateExpression="SET accompaniments.#t.#s = :f, accompaniments.#t.#e = :e",
                          ExpressionAttributeNames={"#t": task_id, "#s": "status", "#e": "error"},
                          ExpressionAttributeValues={":f": "failed", ":e": message})
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise


def janitor(event, context):
    t = now()
    try:
        advance_portability()
    except Exception as error:   # never let a Google hiccup stop the GPU bookkeeping
        print("portability step failed:", repr(error))
    gpu = describe_gpu()
    worker = get_worker()
    queue = queued_jobs()
    running = [j for j in recent_jobs(100) if j.get("status") == "running"]

    for job in running:
        if t - int(job.get("updated_at", 0)) > STALE_RUNNING_SECONDS:
            print("failing stale job", job["id"])
            table.update_item(Key={"id": job["id"]},
                              UpdateExpression="SET #s = :f, stage = :f, #e = :e, finished_at = :t, updated_at = :t",
                              ExpressionAttributeNames={"#s": "status", "#e": "error"},
                              ExpressionAttributeValues={":f": "failed", ":t": t,
                                                         ":e": "İş zaman aşımına uğradı (sunucu yanıt vermedi)"})
    running = [j for j in running if t - int(j.get("updated_at", 0)) <= STALE_RUNNING_SECONDS]

    for task in all_items(TASKS):
        if task.get("status") == "running" and t - int(task.get("updated_at", 0)) > STALE_RUNNING_SECONDS:
            print("failing stale task", task["id"])
            table.update_item(Key={"id": task["id"]}, UpdateExpression="SET #s = :f, finished_at = :t, updated_at = :t",
                              ExpressionAttributeNames={"#s": "status"}, ExpressionAttributeValues={":f": "failed", ":t": t})
            if task.get("kind") == "transcribe":
                fail_transcription(task["source_id"], "Nota çıkarma zaman aşımına uğradı, tekrar deneyin")
            elif task.get("kind") == "accompany":
                fail_accompaniment(task["source_id"], task["id"], "Eşlik zaman aşımına uğradı, tekrar deneyin")
            else:
                table.update_item(Key={"id": task["job_id"]}, UpdateExpression="SET stems_status = :f, stems_error = :e",
                                  ExpressionAttributeValues={":f": "failed", ":e": "Vokal ayırma zaman aşımına uğradı, tekrar deneyin"})

    if gpu["state"] == "stopped":
        if queue and worker.get("state") == "error":
            # The box failed and powered itself off; restarting it unattended would loop
            # (and bill) forever. The next user action (new job, stems, start) retries.
            print("jobs waiting but worker errored; not auto-starting")
        elif queue:
            print("jobs waiting, starting GPU:", ensure_gpu())
        elif worker.get("state") not in (None, "stopped"):
            set_worker(state="stopped", message="GPU kapalı (boşta)")
        return {"gpu": "stopped", "queued": len(queue)}

    if gpu["state"] != "running":
        return {"gpu": gpu["state"]}

    heartbeat = int(worker.get("heartbeat_at") or 0)
    last_activity = max(int(worker.get("last_activity_at") or 0), heartbeat if worker.get("state") == "setup" else 0,
                        gpu["launched_at"])
    idle_for = t - last_activity
    agent_dead = t - max(heartbeat, gpu["launched_at"]) > STALE_HEARTBEAT_SECONDS
    # First boot installs drivers/models and can take ~30 min; the agent heartbeats throughout.
    if agent_dead:
        stop_gpu("Worker yanıt vermiyor, GPU durduruldu", failed=True)
    elif not queue and not running and idle_for > (IDLE_MINUTES + 5) * 60:
        stop_gpu(f"{IDLE_MINUTES} dakikadan uzun süre boşta")
    return {"gpu": gpu["state"], "idle_for": idle_for, "queued": len(queue), "running": len(running)}
