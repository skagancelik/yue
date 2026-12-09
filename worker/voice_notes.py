"""Sung notes of one recording with GAME (openvpi's Generative Adaptive MIDI Extractor, the successor
of SOME), a model made for singing voice: note starts and ends and a pitch for each, sung words or
hummed "dım dım" alike. Runs its ONNX export on the CPU (onnxruntime), so it needs no GPU and can run
next to SheetSage2.

    /opt/yue/voice/.venv/bin/python voice_notes.py <model dir> <audio> <out.json>

Writes [{"t0": s, "t1": s, "midi": float}] (seconds from the start of the recording, voiced notes only).
The studio puts them on a beat grid (web/midi.js toScore, via worker/voice-score.js).
Model: GAME 1.0 medium ONNX (v1.0.3), weights CC BY-NC-SA 4.0, code MIT (github.com/openvpi/GAME).
"""
import json
import sys
from pathlib import Path

import librosa
import numpy as np
import onnxruntime as ort

STEPS = 8              # D3PM refinement steps of the note boundaries (the model's own default)
SEG_THRESHOLD = 0.2    # boundary confidence (the model's recommended value)
RADIUS = 2             # frames between two boundaries at least
PRESENCE = 0.2         # a note sounds above this confidence


def chunks(y, sr, db=-40.0, min_len=1.0, min_gap=0.2, keep=0.1, hop=0.02):
    """The recording cut at its silences (as GAME's own slicer does): [(start seconds, samples)].
    Silences of min_gap or more split it, keeping up to `keep` seconds of each; pieces stay >= min_len."""
    h = int(sr * hop)
    rms = librosa.feature.rms(y=y, frame_length=4 * h, hop_length=h)[0]
    quiet = rms < 10 ** (db / 20)
    gaps, i, n = [], 0, len(quiet)
    while i < n:
        if not quiet[i]:
            i += 1
            continue
        j = i
        while j < n and quiet[j]:
            j += 1
        if (j - i) * hop >= min_gap:
            gaps.append((i, j))
        i = j
    pieces, start, pad = [], 0, int(keep / hop)
    for a, b in gaps:
        end = min(a + pad, b)
        if (end - start) * hop >= min_len:
            pieces.append((start, end))
            start = max(b - pad, end)
    if (n - start) * hop > 0.05:
        pieces.append((start, n))
    out = []
    for a, b in pieces:
        seg = y[a * h: min(len(y), b * h)]
        if len(seg) and np.max(np.abs(seg)) >= 10 ** (db / 20):
            out.append((a * h / sr, seg))
    return out


class Game:
    def __init__(self, model_dir):
        d = Path(model_dir)
        self.config = json.loads((d / "config.json").read_text())
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        load = lambda name: ort.InferenceSession(str(d / f"{name}.onnx"), opts, providers=["CPUExecutionProvider"])
        self.encoder, self.segmenter, self.estimator, self.bd2dur = (load(n) for n in ("encoder", "segmenter", "estimator", "bd2dur"))

    def notes(self, wav, language=0):
        wav = wav.astype(np.float32)[None]
        duration = np.array([wav.shape[1] / self.config["samplerate"]], np.float32)
        x_seg, x_est, mask = self.encoder.run(None, {"waveform": wav, "duration": duration})
        known = np.zeros(mask.shape, bool)
        bounds = known
        for i in range(STEPS):
            bounds = self.segmenter.run(None, {
                "x_seg": x_seg, "language": np.array([language], np.int64), "known_boundaries": known,
                "prev_boundaries": bounds, "t": np.array([i / STEPS], np.float32), "maskT": mask,
                "threshold": np.array(SEG_THRESHOLD, np.float32), "radius": np.array(RADIUS, np.int64)})[0]
        durations, mask_n = self.bd2dur.run(None, {"boundaries": bounds, "maskT": mask})
        presence, scores = self.estimator.run(None, {
            "x_est": x_est, "boundaries": bounds, "maskT": mask, "maskN": mask_n,
            "threshold": np.array(PRESENCE, np.float32)})
        out, t = [], 0.0
        for d, valid, sounding, midi in zip(durations[0], mask_n[0], presence[0], scores[0]):
            if not valid:
                break
            if sounding:
                out.append({"t0": round(t, 4), "t1": round(t + float(d), 4), "midi": round(float(midi), 3)})
            t += float(d)
        return out

    def transcribe(self, audio):
        sr = self.config["samplerate"]
        y, _ = librosa.load(audio, sr=sr, mono=True)
        notes = []
        for start, piece in chunks(y, sr):
            for n in self.notes(piece):
                notes.append({**n, "t0": round(n["t0"] + start, 4), "t1": round(n["t1"] + start, 4)})
        return notes


def main():
    model_dir, audio, out = sys.argv[1:4]
    notes = Game(model_dir).transcribe(audio)
    if not notes:
        raise SystemExit("Seste söylenen nota bulunamadı")
    Path(out).write_text(json.dumps(notes))
    print(f"{len(notes)} notes")


if __name__ == "__main__":
    main()
