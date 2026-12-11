"""ACE-Music requests (worker/ace.py), run without a GPU: python3 tests/ace_test.py"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "worker"))
import ace  # noqa: E402

# The layout SheetSage2 writes and the studio sends: 4/4, L:1/16, 120 BPM (2 s a bar).
SCORE = """X:1
T:
M:4/4
L:1/16
Q:1/4=120
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:Bb
% intro
V: Vocal
Z2|
V: Ins
"Bb"B4c4d4e4|f16|
% verse
V: Vocal
"Bb"B2c2c2c2c4E2F2-|"Eb"F2d4d6z4|[FA]8 z8|
V: Ins
Z3|
"""

seconds = ace.score_seconds(SCORE)
assert abs(seconds - 10.0) < 1e-6, seconds          # 5 bars of 2 s, in both voices
assert ace.score_seconds("X:1\nK:C\nCDEF|") is None  # no tempo: the model picks the length
assert abs(ace.score_seconds("M:6/8\nL:1/8\nQ:3/8=60\nK:C\nCDE FGA|c6|") - 4.0) < 1e-6   # two bars of two dotted-quarter beats

body = ace.session_request("Pop, warm male vocal", "[Verse]\nBir iki", 7, abc=SCORE, concurrency=2)
assert body == {"caption": "Pop, warm male vocal", "lyrics": "[Verse]\nBir iki", "seed": 7, "abc": True,
                "concurrency": 2, "score": SCORE, "duration": 14.0}, body
assert "duration" not in ace.session_request("Pop", "", 1)
assert ace.session_request("Pop", "", 1, abc="X:1\nM:4/4\nL:1/4\nQ:1/4=60\nK:C\n" + "C4|" * 700)["duration"] == 600

assert ace.text_error("Pop", "x" * 4093) is None
assert "4096" in ace.text_error("Pop", "x" * 4094)
assert ace.text_error("  ", "la") is not None

stage = None
for event, expected in [({"event": "status"}, None), ({"event": "lm_progress", "stage": "plan"}, "planning"),
                        ({"event": "abc_prefix"}, "planning"), ({"event": "lm_progress", "stage": "music"}, "semantic"),
                        ({"event": "dit"}, "semantic"), ({"event": "stage_end", "stage": "music"}, "semantic")]:
    stage = ace.stage_of(event, stage)
    assert stage == expected, (event, stage)
assert ace.stage_of({"event": "decoder"}, "planning") == "synthesis"
print("ace ok")
