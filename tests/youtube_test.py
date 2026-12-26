"""YouTube links the studio takes (api/handler.py youtube_id), run without AWS."""
import os
import sys
import types
from pathlib import Path

for name in ("boto3", "boto3.dynamodb", "boto3.dynamodb.conditions", "botocore", "botocore.config", "botocore.exceptions"):
    sys.modules[name] = types.ModuleType(name)
sys.modules["boto3"].client = lambda *a, **k: None
sys.modules["boto3"].resource = lambda *a, **k: types.SimpleNamespace(Table=lambda name: None)
sys.modules["boto3.dynamodb.conditions"].Key = object
sys.modules["botocore.config"].Config = lambda **k: None
sys.modules["botocore.exceptions"].ClientError = type("ClientError", (Exception,), {})
for key, value in {"YUE_REGION": "eu-central-1", "YUE_BUCKET": "b", "YUE_TABLE": "t", "YUE_INSTANCE_ID": "i"}.items():
    os.environ.setdefault(key, value)
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "api"))
import handler  # noqa: E402

ID = "dQw4w9WgXcQ"
good = [
    ID,
    f"https://www.youtube.com/watch?v={ID}",
    f"https://youtube.com/watch?v={ID}&t=10s",
    f"https://m.youtube.com/watch?feature=share&v={ID}",
    f"https://youtu.be/{ID}?si=abc",
    f"youtu.be/{ID}",
    f"https://www.youtube.com/shorts/{ID}",
    f"https://youtube.com/shorts/{ID}?feature=share",
    f"https://www.youtube.com/live/{ID}",
    f"https://www.youtube-nocookie.com/embed/{ID}",
    f"https://music.youtube.com/watch?v={ID}",
    f"  https://www.youtube.com/shorts/{ID}  ",
]
bad = ["", "https://vimeo.com/123", f"https://evil.com/watch?v={ID}", f"https://youtube.com.evil.com/shorts/{ID}",
       "https://www.youtube.com/watch?v=short", "https://www.youtube.com/@kanal", "https://www.youtube.com/playlist?list=PL1"]
for url in good:
    assert handler.youtube_id(url) == ID, url
for url in bad:
    assert handler.youtube_id(url) is None, url
print(f"youtube links: {len(good)} good, {len(bad)} refused")

# The cookies.txt the studio keeps for yt-dlp: only YouTube/Google lines, and a signed-in session.
line = lambda domain, name: "\t".join([domain, "TRUE", "/", "TRUE", "1999999999", name, "v"])
text, count = handler.check_cookies("\n".join(["# Netscape HTTP Cookie File", line(".youtube.com", "SAPISID"),
                                               line(".youtube.com", "PREF"), line(".example.com", "x"),
                                               line("#HttpOnly_.google.com", "SID")]))
assert count == 3 and "example.com" not in text and text.startswith("# Netscape"), text
for broken in ["", "hello", line(".youtube.com", "PREF"), line(".example.com", "SAPISID"), "x" * 200_001]:
    try:
        handler.check_cookies(broken)
    except handler.HttpError:
        continue
    raise AssertionError(f"accepted: {broken[:60]}")
print("youtube cookies: kept 3 of 4 lines, 5 broken files refused")

# The Google archive the studio follows on its own (advance_portability), with Google faked.
T = 1_800_000_000
settings = {"id": handler.YOUTUBE_SETTINGS, "archive_waiting": {"a"}}
store = {handler.YOUTUBE_SETTINGS: settings,
         "a": {"id": "a", "portability_wanted": True, "import_pending": True, "transcribe_status": "running", "published_at": T - 5000}}
told, taken, google = {}, {}, []
replies = []


def update_item(Key, UpdateExpression, ExpressionAttributeValues=None, **_):
    if UpdateExpression.startswith("DELETE archive_waiting"):
        settings["archive_waiting"] -= ExpressionAttributeValues[":s"]


def set_settings(fields, removes=()):
    settings.update(fields)
    for key in removes:
        settings.pop(key, None)


def fake_google(url, form=None, token=None, json_body=None):
    google.append(url.rsplit("/", 1)[-1])
    return replies.pop(0)


handler.table = types.SimpleNamespace(get_item=lambda Key: {"Item": store.get(Key["id"])}, update_item=update_item)
handler.now = lambda: T
handler.set_youtube_settings = set_settings
handler.portability_token = lambda: "tok"
handler.google_json = fake_google
handler.tell_source = lambda source, message, after=None: told.__setitem__(source["id"], (message, after))
handler.take_from_archive = lambda source, urls: taken.__setitem__(source["id"], urls)
handler.fail_portability = lambda source, message: told.__setitem__(source["id"], ("failed: " + message, None))

replies.append((200, {"archiveJobId": "job1", "accessType": "ACCESS_TYPE_TIME_BASED"}))
handler.advance_portability()
assert google == ["portabilityArchive:initiate"] and settings["archive_state"] == "running" and settings["archive_at"] == T, settings
assert "hazırlıyor" in told["a"][0], told

T += 30   # too soon to ask Google again
handler.advance_portability()
assert google == ["portabilityArchive:initiate"], google

T += 60
replies.append((200, {"state": "IN_PROGRESS"}))
handler.advance_portability()
assert google[-1] == "portabilityArchiveState" and "a" not in taken

T += 60
replies.append((200, {"state": "COMPLETE", "urls": ["https://storage.googleapis.com/b/a.zip?sig=1", "https://evil.com/x.zip",
                                                     "http://storage.googleapis.com/b/c.zip"]}))
handler.advance_portability()
assert taken == {"a": ["https://storage.googleapis.com/b/a.zip?sig=1"]} and settings["archive_state"] == "ready", (taken, settings)

# A video uploaded after that archive waits for the next one: Google allows one a day.
store["b"] = {"id": "b", "portability_wanted": True, "import_pending": True, "transcribe_status": "running", "published_at": T}
store["a"]["portability_urls"] = taken["a"]
settings["archive_waiting"] = {"a", "b"}
calls_before = len(google)
handler.advance_portability()
assert settings["archive_waiting"] == {"b"} and told["b"][1] == settings["archive_at"] + handler.ARCHIVE_GAP_SECONDS, (settings, told)
assert len(google) == calls_before, google

# A day later the next archive is asked for; Google refusing means a retry an hour later.
T = settings["archive_at"] + handler.ARCHIVE_GAP_SECONDS + 1
replies.append((429, {"error": {"status": "RESOURCE_EXHAUSTED", "message": "once a day"}}))
handler.advance_portability()
assert google[-1] == "portabilityArchive:initiate" and told["b"][1] == T + 3600, told

# Without Google's permission the video waits and says how to go on.
def lost():
    raise handler.PortabilityLost()
handler.portability_token = lost
handler.advance_portability()
assert "izin" in told["b"][0], told
print("portability archive: asked, followed, handed over, one a day, waits for permission")
