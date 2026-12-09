"""How clearly a finished cover sings its lyrics: Whisper transcribes the separated vocals and the
transcript is compared, letter by letter, with the lyrics that were sent. Turkish spelling is
close to its sound, so the letter error rate stands in for the phoneme error rate the YuE2 report
picks its candidates by (the lowest of a few candidates is kept).

Runs with the ASR venv (setup-asr.sh), on the GPU while YuE2 is stopped for the vocal split:
    /opt/yue/asr/.venv/bin/python lyric_check.py <vocals.flac> <lyrics.txt> <language|-> <out.json>
The scoring functions need no ML packages (tests import them alone).
"""
import json
import re
import subprocess
import sys

MODEL = "openai/whisper-large-v3-turbo"
REVISION = "41f01f3fe87f28c78e2fbf8b568835947dd65ed9"   # keep in sync with setup-asr.sh
RATE = 16000


def letters(text):
    """The sung letters: no section tags, punctuation, digits or spaces; Turkish lower case."""
    text = re.sub(r"\[[^\]]*\]", " ", text or "")
    text = text.replace("I", "ı").replace("İ", "i").lower()
    return "".join(ch for ch in text if ch.isalpha())


def distance(a, b):
    """Levenshtein distance between two strings."""
    if len(a) < len(b):
        a, b = b, a
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            prev, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, prev + (x != y))
    return row[-1]


def score(lyrics, heard):
    """0–100: 100 = every letter of the lyrics heard as written; None without lyrics."""
    want, got = letters(lyrics), letters(heard)
    if not want:
        return None
    return max(0, round(100 * (1 - distance(want, got) / len(want))))


def language_of(style, lyrics):
    """Whisper's language code: from the style's language, else Turkish letters, else detected."""
    style = (style or "").lower()
    if re.search(r"turkish|türkçe|turkce", style):
        return "tr"
    if re.search(r"english|ingilizce|İngilizce", style):
        return "en"
    if re.search(r"[çğıöşüÇĞİÖŞÜ]", re.sub(r"\[[^\]]*\]", " ", lyrics or "")):
        return "tr"
    return None


def load_audio(path):
    import numpy as np
    raw = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(path), "-ac", "1", "-ar", str(RATE),
                          "-f", "f32le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32).copy()


def transcribe(path, language):
    import torch
    from transformers import pipeline
    cuda = torch.cuda.is_available()
    asr = pipeline("automatic-speech-recognition", model=MODEL, revision=REVISION,
                   torch_dtype=torch.float16 if cuda else torch.float32, device="cuda:0" if cuda else "cpu")
    kwargs = {"task": "transcribe", **({"language": language} if language else {})}
    out = asr({"raw": load_audio(path), "sampling_rate": RATE}, chunk_length_s=30, batch_size=8,
              generate_kwargs=kwargs)
    return out["text"].strip()


def main():
    vocals, lyrics_path, language, out = sys.argv[1:5]
    lyrics = open(lyrics_path, encoding="utf-8").read()
    heard = transcribe(vocals, None if language == "-" else language)
    with open(out, "w", encoding="utf-8") as handle:
        json.dump({"heard": heard, "score": score(lyrics, heard)}, handle, ensure_ascii=False)


if __name__ == "__main__":
    main()
