"""Eşlik requests and alignment (worker/accompany.py), run without a GPU: python3 tests/accompany_test.py"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "worker"))
import accompany as a  # noqa: E402

# Requests: a style and 1-3 known roles.
assert a.check_request({"prompt": " warm bass ", "roles": ["bass", "drums"]}) == {"prompt": "warm bass", "roles": ["bass", "drums"]}
assert a.check_request({"prompt": "x", "roles": ["bass+drums+other"]})["roles"] == ["bass+drums+other"]
for bad in ({"prompt": "", "roles": ["bass"]}, {"prompt": "x", "roles": []}, {"prompt": "x", "roles": ["vocals"]},
            {"prompt": "x", "roles": ["bass", "bass"]}, {"prompt": "x", "roles": ["bass", "drums", "other", "bass+drums"]},
            {"prompt": "x" * 301, "roles": ["bass"]}, None):
    try:
        a.check_request(bad)
    except ValueError:
        continue
    raise AssertionError(f"accepted {bad!r}")
# The API takes the same roles.
import ast  # noqa: E402
api = ast.parse((Path(__file__).resolve().parent.parent / "api/handler.py").read_text())
roles = next(ast.literal_eval(n.value) for n in api.body if isinstance(n, ast.Assign)
             and getattr(n.targets[0], "id", "") == "ACCOMPANY_ROLES")
assert roles == a.ROLES, "api/handler.py ACCOMPANY_ROLES must match worker/accompany.py ROLES"

# Alignment. The model answers each fed frame after the encoder's first one, one frame late: feeding
# frames_to_feed(n) frames gives (fed - 1) output frames, and after the lag is cut they cover all n.
F = a.FRAME
for length in (1, F - 1, F, F + 1, 10 * F, 48000 * 37 + 123):
    fed = a.frames_to_feed(length)
    produced = (fed - 1) * F
    start, end, pad = a.aligned_span(produced, length)
    assert start == a.LAG_FRAMES * F, (length, start)
    assert end - start == length and pad == 0, (length, start, end, pad)
# A short output (should not happen) is padded with silence to the recording's length, never cut short.
start, end, pad = a.aligned_span(5 * F, 10 * F)
assert (start, end, pad) == (F, 5 * F, 6 * F)
assert a.aligned_span(0, 100) == (0, 0, 100)

# A sample at the recording's time t is answered at output sample t + lag, which lands at t.
length = 20 * F
produced = list(range((a.frames_to_feed(length) - 1) * F))   # output sample i = model time i
start, end, pad = a.aligned_span(len(produced), length)
laid = produced[start:end]
assert laid[0] == a.LAG_FRAMES * F and len(laid) == length

print("accompany ok")
