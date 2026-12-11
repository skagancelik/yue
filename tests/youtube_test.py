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

# The Google archive links the browser hands over: only https links on Google's storage hosts.
store = {"s": {"id": "s", "owner": handler.SOURCES, "portability_job": "job1", "key": "sources/s.m4a"}}
calls = []
handler.table = types.SimpleNamespace(get_item=lambda Key: {"Item": store.get(Key["id"])},
                                      update_item=lambda **k: calls.append(k), put_item=lambda **k: calls.append(k))
handler.public_source = lambda source: source
handler.ensure_gpu = lambda quick=False: "pending"
for urls in [[], ["http://storage.googleapis.com/a"], ["https://evil.com/a"], ["https://storage.googleapis.com.evil.com/a"], "x"]:
    try:
        handler.portability_ready("s", {"urls": urls})
    except handler.HttpError:
        continue
    raise AssertionError(f"accepted: {urls}")
handler.portability_ready("s", {"urls": ["https://storage.googleapis.com/bucket/a.zip?X-Goog-Signature=1",
                                          "https://takeout-download.usercontent.google.com/x"]})
assert any("portability_urls" in c.get("UpdateExpression", "") for c in calls), calls
print("portability links: 5 refused, Google storage accepted")
