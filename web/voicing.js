"use strict";
// What the recording itself says about where words are sung and where the singer only hums.
//
// The melody extraction gives notes, not words: a hummed interlude ("mmm", "dım dım", "laa") looks
// like any sung line. Words have consonants; a hiss (s, ş, z, t, ç, f, h, k …) puts most of a short
// frame's energy in the high frequencies, a hum or a vowel almost none. So a stretch of a few
// seconds where the voice sounds and nothing hisses is hummed.
//
// The score's seconds are not the recording's: the extraction may start the first bar a little
// late and round the tempo (125 for 126.3), so the times drift by a second or two over a song.
// fit finds the stretch and shift that put the score's notes on the pitches heard (pitch class,
// a semitone either way), and the hummed stretches are read through it.
//
//   frames(samples, rate) → { hop, pitch: [midi | 0], hiss: [0 | 1], loud: [0 | 1] }
//   fit(frames, tl) → { scale, offset, match } | null     (audio second = score second × scale + offset)
//   hummedNotes(frames, tl) → [bool per vocal note number] | null

const Voicing = (() => {
  const HOP = 0.02;
  const HUM_SECONDS = 5;      // shorter quiet stretches are sung words without a hiss in them
  const FIT_MIN = 0.6;        // below this the notes are not the recording's: no hum is read

  // Averages of `step` samples: a plain low-pass and decimation.
  function decimate(samples, step) {
    const n = Math.floor(samples.length / step);
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < step; k++) s += samples[i * step + k];
      x[i] = s / step;
    }
    return x;
  }

  function frames(samples, rate) {
    // A hiss is heard at 16 kHz (up to 8 kHz); a voice's pitch at 8 kHz.
    const step = Math.max(1, Math.round(rate / 16000));
    const wide = decimate(samples, step);
    const x = decimate(wide, 2);
    const sr = rate / step / 2;
    const n = x.length;
    const hop = Math.round(sr * HOP), W = Math.round(sr * 0.064);
    const minLag = Math.floor(sr / 500), maxLag = Math.ceil(sr / 40);
    const energy = [], pitch = [], hissy = [];
    const d = new Float32Array(maxLag + 1);
    for (let s = 0; s + W + maxLag < n; s += hop) {
      // Hiss: in the 20 ms at 16 kHz, the change from sample to sample carries over half the energy.
      let e = 0, diff = 0;
      for (let i = 2 * s + 1; i < 2 * (s + hop) && i < wide.length; i++) {
        e += wide[i] * wide[i];
        const t = wide[i] - wide[i - 1];
        diff += t * t;
      }
      hissy.push(e > 0 && diff / e > 0.5);
      let ew = 0;
      for (let i = 0; i < W; i++) ew += x[s + i] * x[s + i];
      energy.push(ew / W);
      // YIN: the lag whose cumulative-mean-normalised difference first dips below 0.15.
      let run = 0, lag = -1;
      for (let L = 1; L <= maxLag; L++) {
        let a = 0;
        for (let i = 0; i < W; i++) { const t = x[s + i] - x[s + i + L]; a += t * t; }
        d[L] = a;
        run += a;
        if (lag < 0 && L >= minLag && run > 0 && (a * L) / run < 0.15) lag = L;
        if (lag > 0 && L > lag && d[L] >= d[L - 1]) break;
      }
      if (lag > 0) while (lag + 1 <= maxLag && d[lag + 1] < d[lag] && d[lag + 1] !== 0) lag++;
      pitch.push(lag > 0 ? Math.round(69 + 12 * Math.log2(sr / lag / 440)) : 0);
    }
    // Loud: well above the recording's quiet (a twentieth of its median frame energy).
    const sorted = [...energy].sort((a, b) => a - b);
    const floor = (sorted[sorted.length >> 1] || 0) * 0.05;
    const loud = energy.map((e) => (e > floor ? 1 : 0));
    return {
      hop: HOP,
      pitch: pitch.map((m, i) => (loud[i] && energy[i] > floor * 4 ? m : 0)),
      hiss: hissy.map((h, i) => (h && loud[i] ? 1 : 0)),
      loud,
    };
  }

  function fit(fr, tl) {
    const notes = tl.vocal.filter((n) => n.t1 > n.t0);
    if (!notes.length) return null;
    const score = (scale, offset) => {
      let heard = 0, ok = 0;
      for (const n of notes) {
        const a = Math.max(0, Math.round((n.t0 * scale + offset) / fr.hop)), b = Math.min(fr.pitch.length, Math.round((n.t1 * scale + offset) / fr.hop));
        for (let k = a; k < b; k++) {
          const p = fr.pitch[k];
          if (!p) continue;
          heard++;
          const off = (((n.midi - p) % 12) + 18) % 12 - 6;
          if (Math.abs(off) <= 1) ok++;
        }
      }
      return heard > notes.length ? ok / heard : 0;
    };
    let best = { scale: 1, offset: 0, match: score(1, 0) };
    const search = (scales, offsets) => {
      for (const scale of scales) for (const offset of offsets) {
        const match = score(scale, offset);
        if (match > best.match) best = { scale, offset, match };
      }
    };
    const range = (from, to, step) => Array.from({ length: Math.round((to - from) / step) + 1 }, (_, k) => from + k * step);
    search(range(0.9, 1.1, 0.01), range(-3, 3, 0.1));
    search(range(best.scale - 0.01, best.scale + 0.01, 0.002), range(best.offset - 0.1, best.offset + 0.1, 0.02));
    return best.match >= FIT_MIN ? best : null;
  }

  // The vocal notes (by number) that fall in a hummed stretch: HUM_SECONDS or more of voice with
  // no hiss (short silences inside it, breaths, do not end it; a hiss does).
  function hummedNotes(fr, tl) {
    const f = fit(fr, tl);
    if (!f) return null;
    const quiet = new Array(fr.hiss.length).fill(false);
    let start = -1, voiced = 0;
    const close = (end) => {
      if (start >= 0 && voiced * fr.hop >= HUM_SECONDS * 0.6 && (end - start) * fr.hop >= HUM_SECONDS) for (let k = start; k < end; k++) quiet[k] = true;
      start = -1;
      voiced = 0;
    };
    for (let k = 0; k <= fr.hiss.length; k++) {
      if (k === fr.hiss.length || fr.hiss[k]) { close(k); continue; }
      if (fr.pitch[k]) {
        if (start < 0) start = k;
        voiced++;
      }
    }
    const out = [];
    for (const n of tl.vocal) {
      const mid = ((n.t0 + n.t1) / 2) * f.scale + f.offset;
      const k = Math.round(mid / fr.hop);
      if (out[n.number] == null) out[n.number] = k >= 0 && k < quiet.length && quiet[k];
    }
    return out;
  }

  return { frames, fit, hummedNotes, HOP, HUM_SECONDS };
})();

if (typeof module !== "undefined") module.exports = Voicing;
