"""yue-publish Lambda: finishes a recording made in the studio and puts it on YouTube.

The API writes publish/<source id> to the bucket; S3 invokes this function with it. Two steps:
1. a take recorded in the browser is rewritten in its own container (no re-encoding), because
   MediaRecorder leaves out the length and the seek index;
2. when an upload was asked for, the recording becomes an MP4 (black picture with its name) and goes
   to the user's channel as an unlisted video.
The recording itself is already safe in the studio: whatever fails here only marks the upload.
"""
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

from botocore.exceptions import ClientError

import handler
from handler import BUCKET, HttpError, now, s3, table

HERE = Path(__file__).resolve().parent
FFMPEG = os.environ.get("YUE_FFMPEG", str(HERE / "ffmpeg"))
FONTS = os.environ.get("YUE_FONTS", str(HERE / "fonts"))
CREDIT = "Söz & Beste: Serkan Kağan Çelik ©️ Tüm Hakları Saklıdır"
UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status"
UPLOAD_TRIES = 6


def run(args):
    result = subprocess.run([FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", *args],
                            capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError(f"ffmpeg: {result.stderr.strip()[-600:]}")


# ---------------------------------------------------------------- the recording's own file

def finalize(source, path):
    """The same sound with its length and seek index written. Returns the path to use from here on."""
    fixed = path.with_name("fixed" + path.suffix)
    run(["-i", str(path), "-map", "0:a:0", "-c", "copy",
         *(["-movflags", "+faststart"] if path.suffix in (".m4a", ".mp4") else []), str(fixed)])
    if fixed.stat().st_size < path.stat().st_size * 0.5:
        raise RuntimeError("rewritten recording is too small")
    content_type = s3.head_object(Bucket=BUCKET, Key=source["key"]).get("ContentType") or "application/octet-stream"
    with fixed.open("rb") as body:
        s3.put_object(Bucket=BUCKET, Key=source["key"], Body=body, ContentType=content_type)
    return fixed


# ---------------------------------------------------------------- video

def video_title(name):
    """The recording's name as YouTube takes it: no file extension, no < >, at most 100 characters."""
    name = re.sub(r"\.(mp3|wav|flac|m4a|aac|ogg|opus|webm|aiff?|mp4|mov)$", "", name or "", flags=re.I)
    name = re.sub(r"\s+", " ", re.sub(r"[<>\x00-\x1f]", " ", name)).strip()
    return name[:100].strip() or "Ses kaydı"


def title_card(title):
    """An ASS subtitle with the title in the middle of the picture; libass wraps long ones. Braces and
    backslashes are its markup, and the font has no emoji."""
    text = re.sub(r"[{}\\]", " ", title)
    text = "".join(ch for ch in text if ord(ch) < 0x2190).strip()
    size = 72 if len(text) <= 40 else 54
    return f"""[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: T,Inter SemiBold,{size},&H00FFFFFF,&H00000000,&H00000000,0,0,1,0,0,5,120,120,60,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,9:59:59.00,T,,0,0,0,,{text}
"""


def make_video(sound, title, folder):
    """The sound under a still black picture with the title: one picture, repeated."""
    card, picture, video = folder / "title.ass", folder / "title.png", folder / "video.mp4"
    card.write_text(title_card(title), encoding="utf-8")
    run(["-f", "lavfi", "-i", "color=black:s=1280x720:r=1", "-vf", f"ass={card}:fontsdir={FONTS}", "-frames:v", "1", str(picture)])
    run(["-loop", "1", "-framerate", "5", "-i", str(picture), "-i", str(sound), "-map", "0:v", "-map", "1:a:0",
         "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-pix_fmt", "yuv420p", "-g", "25",
         "-c:a", "aac", "-b:a", "256k", "-ar", "48000", "-shortest", "-fflags", "+shortest", "-max_interleave_delta", "200M",
         "-movflags", "+faststart", str(video)])
    return video


# ---------------------------------------------------------------- YouTube

def youtube_error(status, body):
    """What to tell the user about a refused YouTube call."""
    try:
        error = json.loads(body).get("error") or {}
        reason = ((error.get("errors") or [{}])[0]).get("reason") or ""
        message = error.get("message") or ""
    except (ValueError, AttributeError):
        reason, message = "", ""
    known = {
        "quotaExceeded": "YouTube'un günlük yükleme kotası doldu; yarın tekrar dene",
        "uploadLimitExceeded": "Kanalın günlük yükleme sınırı doldu; yarın tekrar dene",
        "youtubeSignupRequired": "Bu Google hesabında YouTube kanalı yok",
        "accessNotConfigured": "Google Cloud projesinde YouTube Data API v3 açık değil",
    }
    return known.get(reason) or f"YouTube yüklemeyi reddetti ({status}): {re.sub('<[^>]+>', '', message) or reason or 'bilinmeyen hata'}"


def start_upload(token, metadata, size):
    request = urllib.request.Request(UPLOAD_URL, method="POST", data=json.dumps(metadata).encode("utf-8"), headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": str(size), "X-Upload-Content-Type": "video/mp4"})
    try:
        with urllib.request.urlopen(request, timeout=60) as reply:
            return reply.headers["Location"]
    except urllib.error.HTTPError as error:
        raise HttpError(502, youtube_error(error.code, error.read()))


def put(url, headers, body):
    parts = urllib.parse.urlsplit(url)
    connection = (http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection)(parts.netloc, timeout=120)
    try:
        connection.request("PUT", f"{parts.path}?{parts.query}", body=body, headers=headers)
        reply = connection.getresponse()
        return reply.status, dict(reply.getheaders()), reply.read()
    finally:
        connection.close()


def send_file(url, path, pause=time.sleep):
    """One resumable upload, continued from what YouTube has after a dropped connection or a 5xx, so
    a retry never makes a second video."""
    size = path.stat().st_size
    sent = 0
    for attempt in range(UPLOAD_TRIES):
        try:
            if attempt:
                pause(min(2 ** attempt, 30))
                status, headers, body = put(url, {"Content-Length": "0", "Content-Range": f"bytes */{size}"}, b"")
                if status == 308:
                    got = {k.lower(): v for k, v in headers.items()}.get("range")
                    sent = int(got.rsplit("-", 1)[1]) + 1 if got else 0
            if not attempt or status == 308:
                with path.open("rb") as file:
                    file.seek(sent)
                    status, headers, body = put(url, {"Content-Length": str(size - sent), "Content-Type": "video/mp4",
                                                      "Content-Range": f"bytes {sent}-{size - 1}/{size}"}, file)
        except (OSError, http.client.HTTPException) as error:
            print("upload interrupted:", repr(error))
            status = 0
            continue
        if status in (200, 201):
            return json.loads(body)
        if status != 308 and status < 500:
            raise HttpError(502, youtube_error(status, body))
        print("upload answered", status)
    raise HttpError(502, "YouTube'a yükleme yarıda kaldı; tekrar dene")


def upload(source, sound, folder):
    token = handler.youtube_access_token()
    title = video_title(source["name"])
    video = make_video(sound, title, folder)
    metadata = {
        "snippet": {"title": title, "categoryId": "10",
                    "description": "\n\n".join(["Serkanify Studio ses kaydı", *([CREDIT] if source.get("copyright") else [])])},
        "status": {"privacyStatus": "unlisted", "selfDeclaredMadeForKids": False, "embeddable": True},
    }
    done = send_file(start_upload(token, metadata, video.stat().st_size), video)
    return {"video_id": done["id"], "privacy": (done.get("status") or {}).get("privacyStatus") or "unlisted"}


# ---------------------------------------------------------------- one recording

def set_state(source_id, fields, expected=None):
    """The upload's state on the recording. False when the recording is gone or not in `expected`."""
    values = {":u": {**fields, "at": now()}}
    condition, names = "attribute_exists(id)", {}
    if expected:
        condition, names = "youtube_upload.#s = :e", {"#s": "status"}
        values[":e"] = expected
    try:
        table.update_item(Key={"id": source_id}, UpdateExpression="SET youtube_upload = :u", ConditionExpression=condition,
                          ExpressionAttributeValues=values, **({"ExpressionAttributeNames": names} if names else {}))
        return True
    except ClientError as error:
        if error.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        return False


def process(source_id):
    source = table.get_item(Key={"id": source_id}).get("Item")
    if not source or source.get("owner") != handler.SOURCES:
        return
    # Only one run takes a queued upload, so a repeated S3 event cannot upload twice.
    wanted = (source.get("youtube_upload") or {}).get("status") == "queued" and set_state(source_id, {"status": "running"}, expected="queued")
    unfinished = source.get("recorded") and not source.get("finalized")
    if not wanted and not unfinished:
        return
    folder = Path(tempfile.mkdtemp(dir="/tmp"))
    try:
        sound = folder / f"sound.{source['key'].rsplit('.', 1)[1]}"
        s3.download_file(BUCKET, source["key"], str(sound))
        if unfinished:
            try:
                sound = finalize(source, sound)
                table.update_item(Key={"id": source_id}, UpdateExpression="SET finalized = :y", ConditionExpression="attribute_exists(id)",
                                  ExpressionAttributeValues={":y": True})
            except Exception as error:   # the take plays without it; never lose the upload over this
                print("could not finalize", source_id, repr(error))
        if wanted:
            set_state(source_id, {"status": "succeeded", **upload(source, sound, folder)})
    except Exception as error:
        print("publish failed", source_id, repr(error))
        if wanted:
            set_state(source_id, {"status": "failed", "error": error.message if isinstance(error, HttpError)
                                  else "Video hazırlanamadı ya da YouTube'a ulaşılamadı; tekrar dene"})
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def main(event, context):
    for record in event.get("Records", []):
        key = urllib.parse.unquote_plus(record["s3"]["object"]["key"])
        match = re.fullmatch(handler.PUBLISH_PREFIX + r"([0-9a-f]{32})", key)
        if match:
            process(match.group(1))
            s3.delete_object(Bucket=BUCKET, Key=key)
