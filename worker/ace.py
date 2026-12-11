"""ACE-Music V1 Flash requests: what the studio sends to the `acemusic` service (POST /api/sessions)
and how long a score plays. Pure functions, so they are tested without a GPU (tests/ace_test.py).

What the model reads (acemusic/lm/contract.py and docs/PROMPTING.md of its repository): a caption
(the style: genre, voice, instruments, mood, production) and lyrics with section tags, together at
most 4096 characters; an ABC score in the layout SheetSage2 writes (V: Vocal sung, V: Ins played,
chord names, `% section` comments), which it follows instead of writing its own, its tempo, key and
metre going into the song's plan. The same layout YuE2 reads, so the studio's compiled score goes
as it is.
"""
import re
from fractions import Fraction

MAX_TEXT = 4096            # caption + lyrics, the model's limit
MAX_SECONDS = 600
TAIL_SECONDS = 4           # the last note rings out a little past the last bar line


def text_error(style, lyrics):
    """Why the caption and lyrics cannot go to ACE-Music, in the user's words, or None."""
    if not (style or "").strip():
        return "ACE-Music için stil boş olamaz"
    total = len(style.strip()) + len((lyrics or "").strip())
    if total > MAX_TEXT:
        return (f"ACE-Music stil ve sözü birlikte en çok {MAX_TEXT} karakter okur; bu istek {total} karakter. "
                "Sözü ya da stili kısalt.")
    return None


def _length(token, unit):
    """The length of one ABC note or rest token's duration suffix ('', '2', '/2', '3/2', '//')."""
    match = re.fullmatch(r"(\d*)(/*)(\d*)", token)
    if not match:
        return unit
    num = int(match[1]) if match[1] else 1
    if not match[2]:
        return unit * num
    den = int(match[3]) if match[3] else 2 ** len(match[2])
    return unit * Fraction(num, den)


def score_seconds(abc):
    """How long the score plays: the longest voice, from its notes, rests and multi-bar rests, at
    the score's tempo. None when the score has no tempo or no notes."""
    meter = re.search(r"^M:\s*(\d+)/(\d+)\s*$", abc, re.M)
    unit = re.search(r"^L:\s*(\d+)/(\d+)\s*$", abc, re.M)
    tempo = re.search(r"^Q:\s*(\d+)/(\d+)\s*=\s*(\d+(?:\.\d+)?)\s*$", abc, re.M)
    if not tempo:
        return None
    bar = Fraction(int(meter[1]), int(meter[2])) if meter else Fraction(1)
    unit = Fraction(int(unit[1]), int(unit[2])) if unit else Fraction(1, 8)
    beat = Fraction(int(tempo[1]), int(tempo[2]))
    per_second = Fraction(str(tempo[3])) * beat / 60   # whole notes per second
    voices, current = {}, None
    body = abc[re.search(r"^K:.*$", abc, re.M).end():] if re.search(r"^K:.*$", abc, re.M) else abc
    for line in body.splitlines():
        line = line.split("%", 1)[0].strip()
        voice = re.match(r"^V:\s*(\S+)", line)
        if voice:
            current = voice[1]
            continue
        if not line or re.match(r"^[A-Za-z]:", line):
            continue
        line = re.sub(r'"[^"]*"|![^!]*!|\{[^}]*\}', "", line)   # chords, decorations, grace notes
        total = Fraction(0)
        for match in re.finditer(r"Z(\d*)|[zx]([\d/]*)|[\^=_]*[A-Ga-g][,']*([\d/]*)|\[[^\]]*\]([\d/]*)", line):
            if match.group(0).startswith("Z"):
                total += bar * (int(match[1]) if match[1] else 1)
            elif match[2] is not None:
                total += _length(match[2], unit)
            elif match[3] is not None:
                total += _length(match[3], unit)
            else:
                total += _length(match[4], unit)
        voices[current] = voices.get(current, Fraction(0)) + total
    longest = max(voices.values(), default=Fraction(0))
    if longest <= 0:
        return None
    return float(longest / per_second)


def session_request(style, lyrics, seed, abc=None, concurrency=1):
    """The body of POST /api/sessions for one song."""
    body = {"caption": style.strip(), "lyrics": (lyrics or "").strip(), "seed": int(seed),
            "abc": True, "concurrency": concurrency}
    if abc:
        body["score"] = abc
        seconds = score_seconds(abc)
        if seconds:
            # A song as long as its score; without it the plan picks a length from the lyrics.
            body["duration"] = round(min(MAX_SECONDS, seconds + TAIL_SECONDS), 1)
    return body


# The service's progress, in the studio's stage names (worker/agent.py STAGE_TEXT).
STAGES = {"plan": "planning", "abc": "planning", "music": "semantic"}


def stage_of(event, last):
    """The studio stage a service event moves a song to, or `last`."""
    kind = event.get("event")
    if kind in ("lm_progress", "stage_end"):
        return STAGES.get(event.get("stage"), last)
    if kind in ("dit", "decoder", "audio") and last != "semantic":
        return "synthesis"
    return last
