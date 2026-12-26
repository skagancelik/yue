"""Eşlik: Magenta RealTime 3 (mrt3_base, Google DeepMind) plays along with a recording.

The model listens to the recording and makes the bass, drums and/or "other" (pads, guitars, keys)
for it, one 40 ms frame per 40 ms of input, steered by a style text. It never returns the input:
the output is only the accompaniment, so the singer keeps their own take untouched and mixes it
themselves (effects, compression, EQ) without separating anything later.

Runs in its own environment (setup-magenta.sh: magenta-rt with MLX's CUDA backend, the exported
.mlxfn model) and is called by the agent:

    python accompany.py input.wav out_dir request.json

request.json: {"prompt": "...", "roles": ["bass", "drums"] or ["bass+drums+other"], ...}. Each role
is a separate pass over the whole recording and a separate WAV (out_dir/<role>.wav), cut so that it
starts with the recording and is exactly as long: laid next to the take in any editor, they play
in time. out_dir/result.json lists them.

The pure parts (request checks, the alignment) need no GPU and are tested in tests/accompany_test.py.
"""
import json
import sys
import time

SAMPLE_RATE = 48000
FRAME = 1920                 # samples in one 40 ms codec frame at 48 kHz
# The output lags the input by one frame (the SpectroStream step encoder's delay, see
# docs/audio_to_audio.md of magenta-realtime): the first output frame answers the first input frame
# 40 ms late. The files are moved that much earlier so they line up with the recording.
LAG_FRAMES = 1
ROLES = ("bass", "drums", "other", "bass+drums", "bass+other", "drums+other", "bass+drums+other")
MAX_SECONDS = 10 * 60
MAX_PROMPT = 300
# The model card's recommended starting point.
TEMPERATURE, TOP_K = 1.0, 30
CFG = {"musiccoca": 1.4, "audio": 0.6, "role": 3.6}


def check_request(request):
    """The request as the model takes it, or ValueError with the reason in the user's words."""
    if not isinstance(request, dict):
        raise ValueError("Eşlik isteği geçersiz")
    prompt = request.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("Eşlik için stil boş olamaz")
    if len(prompt) > MAX_PROMPT:
        raise ValueError(f"Eşlik stili en çok {MAX_PROMPT} karakter olabilir")
    roles = request.get("roles")
    if not isinstance(roles, list) or not roles or len(roles) > 3 or len(set(roles)) != len(roles) \
            or not all(role in ROLES for role in roles):
        raise ValueError("Eşlik rolleri geçersiz (bass, drums, other ya da birleşimleri; en çok 3)")
    return {"prompt": prompt.strip(), "roles": roles}


def frames_to_feed(length):
    """How many whole frames to feed for a recording of `length` samples: all of it, rounded up,
    plus the lag and the encoder's first frame (which gives no tokens), so the output covers the
    whole recording after it is moved earlier."""
    return -(-length // FRAME) + LAG_FRAMES + 1


def aligned_span(output_length, length):
    """(start, end, pad): the output samples [start, end) laid at the recording's start, then `pad`
    samples of silence, so the file is exactly `length` samples long."""
    start = min(LAG_FRAMES * FRAME, output_length)
    end = min(start + length, output_length)
    return start, end, length - (end - start)


def main(input_path, out_dir, request_path):
    from pathlib import Path

    import numpy as np
    import soundfile as sf
    from magenta_rt import MagentaRTA2AMlxfn, audio

    request = check_request(json.loads(Path(request_path).read_text(encoding="utf-8")))
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    samples, rate = sf.read(input_path, dtype="float32", always_2d=True)
    if rate != SAMPLE_RATE:
        raise SystemExit(f"input must be {SAMPLE_RATE} Hz (the agent converts it with ffmpeg), got {rate}")
    if samples.shape[1] == 1:
        samples = np.repeat(samples, 2, axis=1)
    samples = samples[:, :2]
    length = samples.shape[0]
    if length > MAX_SECONDS * SAMPLE_RATE:
        raise SystemExit(f"Kayıt en çok {MAX_SECONDS // 60} dakika olabilir")
    fed = np.zeros((frames_to_feed(length) * FRAME, 2), dtype=np.float32)
    fed[:length] = samples

    started = time.time()
    mrt = MagentaRTA2AMlxfn(size="mrt3_base", temperature=TEMPERATURE, top_k=TOP_K, cfg_scales=dict(CFG))
    style = mrt.embed_style(request["prompt"], use_mapper=True)
    print(f"model loaded in {time.time() - started:.0f}s", flush=True)
    files = []
    for role in request["roles"]:
        began = time.time()
        made, _ = mrt.generate(audio.Waveform(fed, SAMPLE_RATE), style=style, role=role)
        produced = np.asarray(made.samples, dtype=np.float32)
        start, end, pad = aligned_span(produced.shape[0], length)
        result = np.concatenate([produced[start:end], np.zeros((pad, 2), dtype=np.float32)])
        name = role.replace("+", "-") + ".wav"
        sf.write(str(out / name), np.clip(result, -1, 1), SAMPLE_RATE, subtype="PCM_24")
        seconds = time.time() - began
        print(f"{role}: {length / SAMPLE_RATE:.1f}s of audio in {seconds:.0f}s", flush=True)
        files.append({"role": role, "file": name, "seconds": round(seconds)})
    (out / "result.json").write_text(json.dumps({"files": files, "length": length,
                                                 "seconds": round(time.time() - started)}), encoding="utf-8")


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    main(*sys.argv[1:])
