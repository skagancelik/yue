"""Connecting YouTube (api/handler.py) and uploading a recording (publish/publish.py), without AWS or
Google: a dict stands for the table and the bucket, a local server for YouTube's resumable upload."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import types

ROOT = Path(__file__).resolve().parent.parent
for name in ("boto3", "boto3.dynamodb", "boto3.dynamodb.conditions", "botocore", "botocore.config", "botocore.exceptions"):
    sys.modules[name] = types.ModuleType(name)


class ClientError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.response = {"Error": {"Code": code, "Message": code}}


class Table:
    """Only what these paths use: whole-field SET / REMOVE and the two conditions."""
    def __init__(self):
        self.items = {}

    def get_item(self, Key):
        item = self.items.get(Key["id"])
        return {"Item": dict(item)} if item else {}

    def put_item(self, Item):
        self.items[Item["id"]] = dict(Item)

    def update_item(self, Key, UpdateExpression, ConditionExpression=None, ExpressionAttributeNames=None, ExpressionAttributeValues=None):
        names, values = ExpressionAttributeNames or {}, ExpressionAttributeValues or {}
        item = self.items.get(Key["id"])
        if ConditionExpression == "attribute_exists(id)" and item is None:
            raise ClientError("ConditionalCheckFailedException")
        if ConditionExpression == "youtube_upload.#s = :e" and ((item or {}).get("youtube_upload") or {}).get("status") != values[":e"]:
            raise ClientError("ConditionalCheckFailedException")
        item = self.items.setdefault(Key["id"], {"id": Key["id"]})
        sets, _, removes = UpdateExpression.partition("REMOVE ")
        for part in filter(None, (p.strip() for p in sets.removeprefix("SET ").split(","))):
            field, value = part.split(" = ")
            item[names.get(field, field)] = values[value]
        for field in filter(None, (p.strip() for p in removes.split(","))):
            item.pop(names.get(field, field), None)


class Bucket:
    def __init__(self):
        self.files, self.types = {}, {}

    def put_object(self, Bucket, Key, Body, ContentType=None, **_):
        self.files[Key], self.types[Key] = Body if isinstance(Body, bytes) else Body.read(), ContentType

    def get_object(self, Bucket, Key):
        if Key not in self.files:
            raise ClientError("AccessDenied")
        return {"Body": types.SimpleNamespace(read=lambda: self.files[Key])}

    def copy_object(self, Bucket, Key, CopySource, ContentType=None, **_):
        self.files[Key], self.types[Key] = self.files[CopySource["Key"]], ContentType

    def head_object(self, Bucket, Key):
        return {"ContentLength": len(self.files[Key]), "ContentType": self.types.get(Key)}

    def delete_object(self, Bucket, Key):
        self.files.pop(Key, None)

    def download_file(self, bucket, key, path):
        Path(path).write_bytes(self.files[key])

    def generate_presigned_url(self, *_, Params, **__):
        return "https://s3/" + Params["Key"]


bucket, db = Bucket(), Table()
sys.modules["boto3"].client = lambda name, **k: bucket if name == "s3" else None
sys.modules["boto3"].resource = lambda *a, **k: types.SimpleNamespace(Table=lambda name: db)
sys.modules["boto3.dynamodb.conditions"].Key = object
sys.modules["botocore.config"].Config = lambda **k: None
sys.modules["botocore.exceptions"].ClientError = ClientError
for key, value in {"YUE_BUCKET": "b", "YUE_TABLE": "t", "YUE_INSTANCE_ID": "i"}.items():
    os.environ.setdefault(key, value)
FFMPEG = os.environ.get("YUE_FFMPEG") or shutil.which("ffmpeg")
os.environ["YUE_FFMPEG"], os.environ["YUE_FONTS"] = FFMPEG or "ffmpeg", str(ROOT / "publish")
sys.path[:0] = [str(ROOT / "api"), str(ROOT / "publish")]
import handler  # noqa: E402
import publish  # noqa: E402


def refused(work, words):
    try:
        work()
    except handler.HttpError as error:
        assert words in error.message, error.message
        return
    raise AssertionError(f"not refused: {words}")


# ---- connecting the channel
CLIENT = "123-abc.apps.googleusercontent.com"
refused(handler.start_youtube_connection, "istemci")
handler.update_youtube_settings({"client_id": CLIENT})
settings = handler.update_youtube_settings({"client_secret": "GOCSPX-0123456789abcdef"})
assert settings["client_id"] == CLIENT and settings["has_secret"] and not settings["connected_at"]
assert "GOCSPX" not in json.dumps(settings) and "GOCSPX" not in json.dumps(db.items), "the secret stays in private/"

google = {"token": (200, {"access_token": "at", "refresh_token": "rt", "scope": f"{handler.YOUTUBE_UPLOAD_SCOPE} {handler.YOUTUBE_READ_SCOPE}"}),
          "channels": (200, {"items": [{"snippet": {"title": "Kanalım"}}]}), "revoke": (200, {})}
handler.google_json = lambda url, form=None, token=None: next(v for k, v in google.items() if k in url)


def state():
    url = handler.start_youtube_connection()["url"]
    assert "access_type=offline" in url and "youtube.upload" in url
    return db.items[handler.YOUTUBE_SETTINGS]["oauth_state"]


state()
refused(lambda: handler.finish_youtube_connection({"code": "c", "state": "someone else's"}), "süresi geçti")
good = google["token"]
google["token"] = (200, {**good[1], "scope": handler.YOUTUBE_READ_SCOPE})
refused(lambda s=state(): handler.finish_youtube_connection({"code": "c", "state": s}), "izni verilmedi")
google["token"] = good
used = state()
settings = handler.finish_youtube_connection({"code": "c", "state": used})
assert settings["connected_at"] and settings["channel"] == "Kanalım"
refused(lambda: handler.finish_youtube_connection({"code": "c", "state": used}), "süresi geçti")   # a state works once
handler.update_youtube_settings({"client_id": CLIENT})
assert handler.youtube_settings()["connected_at"], "saving the same client keeps the connection"


# ---- saving a recording
def recording(sound=b"sound", ext="webm", **fields):
    upload = f"uploads/{'a' * 32}.{ext}"
    bucket.files[upload], bucket.types[upload] = sound, f"audio/{ext}"
    db.items["f" * 32] = {"id": "f" * 32, "owner": handler.FOLDERS, "name": "Şarkı"}
    return handler.create_source("f" * 32, {"upload_key": upload, "name": "İlk beste", "recorded": True, "duration": 3.2, "youtube": True, **fields})


saved = recording()
assert saved["recorded"] and saved["duration"] == 3 and saved["youtube_upload"]["status"] == "queued"
assert handler.PUBLISH_PREFIX + saved["id"] in bucket.files
db.items[saved["id"]]["youtube_upload"]["at"] -= handler.STALE_PUBLISH_SECONDS + 1
assert handler.public_source(db.items[saved["id"]])["youtube_upload"]["status"] == "failed", "a lost upload can be retried"
assert handler.upload_source_to_youtube(saved["id"])["youtube_upload"]["status"] == "queued"
assert recording(youtube=False)["youtube_upload"] is None

# ---- the title
assert publish.video_title("Yeni <beste>.m4a") == "Yeni beste"
assert publish.video_title("4.5 dakika") == "4.5 dakika"
assert publish.video_title("ş" * 200) == "ş" * 100 and publish.video_title(" ") == "Ses kaydı"
assert "{" not in publish.title_card(r"a{\b1}b").split("Dialogue:")[1]


# ---- the resumable upload: the first PUT breaks off after 1000 bytes, the second goes on from there
class YouTube(BaseHTTPRequestHandler):
    got, metadata, puts, broken = b"", None, 0, False

    def log_message(self, *_):
        pass

    def answer(self, status, body=b"", **headers):
        self.send_response(status)
        for key, value in {"Content-Length": str(len(body)), **headers}.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        YouTube.metadata = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.answer(200, Location=f"http://127.0.0.1:{self.server.server_port}/upload?id=1")

    def do_PUT(self):
        length, span = int(self.headers["Content-Length"]), self.headers["Content-Range"]
        if span.startswith("bytes */"):
            return self.answer(308, Range=f"bytes=0-{len(YouTube.got) - 1}")
        YouTube.puts += 1
        assert int(span.split()[1].split("-")[0]) == len(YouTube.got)
        if YouTube.puts == 1:
            YouTube.got += self.rfile.read(1000)
            self.rfile.read(length - 1000)
            return self.answer(503)
        YouTube.got += self.rfile.read(length)
        self.answer(200, json.dumps({"id": "dQw4w9WgXcQ", "status": {"privacyStatus": "unlisted"}}).encode())


server = HTTPServer(("127.0.0.1", 0), YouTube)
threading.Thread(target=server.serve_forever, daemon=True).start()
publish.UPLOAD_URL = f"http://127.0.0.1:{server.server_port}/videos"
publish.time.sleep = lambda s: None
publish.send_file.__defaults__ = (lambda s: None,)

if not FFMPEG:
    print("ffmpeg yok: video adımı atlandı")
else:
    with tempfile.TemporaryDirectory() as tmp:
        # A live-streamed webm, like MediaRecorder's: no length in the file.
        raw = subprocess.run([FFMPEG, "-v", "error", "-f", "lavfi", "-i", "sine=440:duration=3", "-c:a", "libopus", "-live", "1", "-f", "webm", "-"],
                             capture_output=True, check=True).stdout
        probe = lambda path: subprocess.run([FFMPEG, "-hide_banner", "-i", str(path)], capture_output=True, text=True).stderr
        take = Path(tmp, "take.webm")
        take.write_bytes(raw)
        assert "Duration: N/A" in probe(take)
        saved = recording(sound=raw)
        event = {"Records": [{"s3": {"object": {"key": handler.PUBLISH_PREFIX + saved["id"]}}}]}
        publish.main(event, None)
        done = handler.public_source(db.items[saved["id"]])["youtube_upload"]
        assert done == {"status": "succeeded", "error": None, "privacy": "unlisted", "url": "https://youtu.be/dQw4w9WgXcQ"}, done
        assert YouTube.metadata["status"]["privacyStatus"] == "unlisted" and YouTube.metadata["snippet"]["title"] == "İlk beste"
        take.write_bytes(bucket.files[db.items[saved["id"]]["key"]])
        assert "Duration: 00:00:03" in probe(take), "the kept recording has its length now"
        video = Path(os.environ.get("PUBLISH_TEST_VIDEO") or Path(tmp, "video.mp4"))
        video.write_bytes(YouTube.got)
        info = probe(video)
        assert "Duration: 00:00:03" in info and "h264" in info and "1280x720" in info and "aac" in info, info
        frame = subprocess.run([FFMPEG, "-v", "error", "-i", str(video), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                               capture_output=True, check=True).stdout
        middle = frame[1280 * 300:1280 * 420]
        assert max(middle) > 200 and max(frame[:1280 * 200]) < 20, "white title in the middle of a black picture"
        # The same event again (S3 may repeat it) does not upload again.
        puts = YouTube.puts
        bucket.files[handler.PUBLISH_PREFIX + saved["id"]] = b""
        publish.main(event, None)
        assert YouTube.puts == puts and handler.PUBLISH_PREFIX + saved["id"] not in bucket.files
        # Google dropped the permission: the recording stays, the card says what to do.
        google["token"] = (400, {"error": "invalid_grant"})
        saved = recording(sound=raw)
        publish.main({"Records": [{"s3": {"object": {"key": handler.PUBLISH_PREFIX + saved["id"]}}}]}, None)
        failed = handler.public_source(db.items[saved["id"]])["youtube_upload"]
        assert failed["status"] == "failed" and "yeniden bağla" in failed["error"], failed
        assert not handler.youtube_settings()["connected_at"] and handler.youtube_settings()["connection_lost_at"]
print("publish ok")
