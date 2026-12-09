"""Söz netliği scoring (worker/lyric_check.py), without Whisper."""
import sys; from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "worker"))
from lyric_check import letters, distance, score, language_of
assert letters("[Verse]\nIşık, İnce yol!") == "ışıkinceyol"
assert distance("kitten", "sitting") == 3
assert score("[Chorus]\nDön bana", "dön bana") == 100
assert score("Dön bana", "") == 0
assert score("[Intro]", "la la") is None
assert 0 < score("Gece yine sessiz", "gece yine sesi") < 100
assert language_of("Turkish, pop", "") == "tr" and language_of("pop", "[Verse]\nyüreğim") == "tr"
assert language_of("English, pop", "") == "en" and language_of("pop", "hello") is None
print("ok   lyric check scoring")
