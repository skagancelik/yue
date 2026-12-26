"use strict";
// MIDI in and out of the studio, and sung notes on the score's beat grid.
//  - parse / write: Standard MIDI Files (type 0/1) as plain objects.
//  - fromScore: an eser tasarımı's score as a MIDI file (Vocal and Ins tracks, tempo, meter, key,
//    the syllables as lyric events, chords and sections as markers).
//  - toScore: notes in seconds (the voice model's transcription of a recording, or an unquantized
//    MIDI file) on a beat grid: the tempo and the first beat are fitted to the notes (or taken from a
//    template score, whose chords and Ins stay), every note snapped to sixteenths, one note at a time.
//  - melody: the melody line of a parsed MIDI file (the track named Vocal/melody/lead, else the
//    busiest one), in seconds and, when the file is on its own grid, in beats.
// Used by the editor (MIDI indir / MIDI'den nota) and by the GPU worker (worker/voice-score.js).

const Midi = (() => {
  const SM = typeof ScoreModel !== "undefined" ? ScoreModel : require("./score-model.js");

  // ---------------------------------------------------------------- Standard MIDI File reading
  function parse(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    let p = 0;
    const u8 = () => { if (p >= bytes.length) throw new Error("MIDI dosyası yarım"); return bytes[p++]; };
    const u16 = () => (u8() << 8) | u8();
    const u32 = () => ((u8() << 24) >>> 0) + (u8() << 16) + (u8() << 8) + u8();
    const str = (n) => { const s = bytes.subarray(p, p + n); p += n; return s; };
    const vlq = () => { let v = 0, b; do { b = u8(); v = (v << 7) | (b & 0x7f); } while (b & 0x80); return v; };
    const text = (b) => new TextDecoder("utf-8").decode(b);
    if (text(str(4)) !== "MThd") throw new Error("Bu bir MIDI dosyası değil");
    const headerLength = u32();
    const format = u16(), count = u16(), division = u16();
    p += headerLength - 6;
    if (division & 0x8000) throw new Error("SMPTE zamanlı MIDI dosyaları desteklenmiyor");
    const out = { format, ppq: division, tracks: [], tempos: [], meters: [], keys: [] };
    for (let t = 0; t < count && p < bytes.length; t++) {
      const id = text(str(4)), length = u32(), end = p + length;
      if (id !== "MTrk") { p = end; continue; }
      const track = { name: "", notes: [], lyrics: [], markers: [], program: null };
      const open = new Map();   // channel*128+key -> [{ tick, vel }]
      let tick = 0, status = 0;
      while (p < end) {
        tick += vlq();
        let b = u8();
        if (b < 0x80) { if (!status) throw new Error("MIDI dosyası bozuk (running status)"); p--; b = status; }
        if (b === 0xff) {
          const type = u8(), len = vlq(), data = str(len);
          if (type === 0x03 && !track.name) track.name = text(data).trim();
          else if (type === 0x05) track.lyrics.push({ tick, text: text(data) });
          else if (type === 0x06 || type === 0x01) track.markers.push({ tick, text: text(data) });
          else if (type === 0x51) out.tempos.push({ tick, us: (data[0] << 16) | (data[1] << 8) | data[2] });
          else if (type === 0x58) out.meters.push({ tick, num: data[0], den: 2 ** data[1] });
          else if (type === 0x59) out.keys.push({ tick, sharps: (data[0] << 24) >> 24, minor: !!data[1] });
          else if (type === 0x2f) break;
          continue;
        }
        if (b === 0xf0 || b === 0xf7) { p += vlq(); continue; }
        status = b;
        const kind = b & 0xf0, channel = b & 0x0f;
        const d1 = u8(), d2 = kind === 0xc0 || kind === 0xd0 ? 0 : u8();
        if (kind === 0xc0 && track.program === null) track.program = d1;
        if (kind !== 0x90 && kind !== 0x80) continue;
        const k = channel * 128 + d1;
        if (kind === 0x90 && d2 > 0) {
          if (!open.has(k)) open.set(k, []);
          open.get(k).push({ tick, vel: d2 });
        } else {
          const list = open.get(k);
          if (!list || !list.length) continue;
          const on = list.shift();
          if (tick > on.tick) track.notes.push({ tick: on.tick, ticks: tick - on.tick, midi: d1, vel: on.vel, channel });
        }
      }
      for (const [k, list] of open) for (const on of list) if (tick > on.tick) track.notes.push({ tick: on.tick, ticks: tick - on.tick, midi: k % 128, vel: on.vel, channel: Math.floor(k / 128) });
      track.notes.sort((a, b) => a.tick - b.tick || b.midi - a.midi);
      p = end;
      out.tracks.push(track);
    }
    out.tempos.sort((a, b) => a.tick - b.tick);
    if (!out.tempos.length || out.tempos[0].tick > 0) out.tempos.unshift({ tick: 0, us: 500000 });
    return out;
  }

  // Ticks to seconds under the file's tempo map.
  function clock(midi) {
    const { ppq, tempos } = midi;
    const marks = [];
    let sec = 0;
    tempos.forEach((t, i) => {
      if (i) sec += ((t.tick - tempos[i - 1].tick) / ppq) * tempos[i - 1].us / 1e6;
      marks.push({ tick: t.tick, sec, us: t.us });
    });
    return (tick) => {
      let m = marks[0];
      for (const x of marks) if (x.tick <= tick) m = x; else break;
      return m.sec + ((tick - m.tick) / ppq) * m.us / 1e6;
    };
  }

  // ---------------------------------------------------------------- Standard MIDI File writing
  // tracks: [{ name, channel, program, notes: [{ tick, ticks, midi, vel }], lyrics: [{ tick, text }],
  // markers: [{ tick, text }] }]; meta: { ppq, bpm, meters: [{ tick, num, den }], key: { sharps, minor } }
  function write({ ppq = 480, bpm = 120, meters = [{ tick: 0, num: 4, den: 4 }], key = null, tracks }) {
    const enc = (s) => Array.from(new TextEncoder().encode(s));
    const vlq = (v) => { const out = [v & 0x7f]; while ((v >>= 7)) out.unshift((v & 0x7f) | 0x80); return out; };
    const chunk = (id, data) => [...enc(id), (data.length >>> 24) & 255, (data.length >>> 16) & 255, (data.length >>> 8) & 255, data.length & 255, ...data];
    const trackBytes = (events) => {
      // events: [{ tick, order, bytes }]; ends are written before starts on the same tick.
      events.sort((a, b) => a.tick - b.tick || a.order - b.order);
      const data = [];
      let last = 0;
      for (const e of events) { data.push(...vlq(e.tick - last), ...e.bytes); last = e.tick; }
      data.push(0, 0xff, 0x2f, 0);
      return chunk("MTrk", data);
    };
    const meta = (type, payload) => [0xff, type, ...vlq(payload.length), ...payload];
    const us = Math.round(60e6 / bpm);
    const conductor = [{ tick: 0, order: 0, bytes: meta(0x03, enc("Serkanify Studio")) },
      { tick: 0, order: 0, bytes: meta(0x51, [(us >> 16) & 255, (us >> 8) & 255, us & 255]) }];
    for (const m of meters) conductor.push({ tick: m.tick, order: 1, bytes: meta(0x58, [m.num, Math.round(Math.log2(m.den)), 24, 8]) });
    if (key) conductor.push({ tick: 0, order: 1, bytes: meta(0x59, [key.sharps & 255, key.minor ? 1 : 0]) });
    const chunks = [trackBytes(conductor)];
    for (const t of tracks) {
      const ch = t.channel || 0;
      const events = [{ tick: 0, order: 0, bytes: meta(0x03, enc(t.name || "")) }];
      if (t.program != null) events.push({ tick: 0, order: 1, bytes: [0xc0 | ch, t.program] });
      for (const m of t.markers || []) events.push({ tick: m.tick, order: 1, bytes: meta(0x06, enc(m.text)) });
      for (const l of t.lyrics || []) events.push({ tick: l.tick, order: 2, bytes: meta(0x05, enc(l.text)) });
      for (const n of t.notes) {
        events.push({ tick: n.tick, order: 3, bytes: [0x90 | ch, n.midi, n.vel || 96] });
        events.push({ tick: n.tick + n.ticks, order: 0, bytes: [0x80 | ch, n.midi, 0] });
      }
      chunks.push(trackBytes(events));
    }
    const header = chunk("MThd", [0, 1, 0, chunks.length, (ppq >> 8) & 255, ppq & 255]);
    return new Uint8Array([...header, ...chunks.flat()]);
  }

  // ---------------------------------------------------------------- score → MIDI
  const headerField = (model, name) => ((model.header.find((l) => l.startsWith(name + ":")) || "").slice(name.length + 1)).trim();
  const SHARPS = { C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, "F#": 6, "C#": 7, F: -1, Bb: -2, Eb: -3, Ab: -4, Db: -5, Gb: -6, Cb: -7,
    Am: 0, Em: 1, Bm: 2, "F#m": 3, "C#m": 4, "G#m": 5, "D#m": 6, "A#m": 7, Dm: -1, Gm: -2, Cm: -3, Fm: -4, Bbm: -5, Ebm: -6, Abm: -7 };

  function tempoOf(model) {
    const q = headerField(model, "Q").match(/^(?:(\d+)\/(\d+)\s*=\s*)?(\d+(?:\.\d+)?)$/);
    const beat = q && q[1] ? Number(q[1]) / Number(q[2]) : 1 / 4;
    return (q ? Number(q[3]) : 120) * beat * 4;   // quarter notes a minute
  }

  // syllables: [{ text, joined }] in order; map[g] = the vocal note number syllable g is sung on.
  function fromScore(model, { syllables = [], map = [], ppq = 480 } = {}) {
    const unit = SM.unitDenominator(model);
    const tick = (u) => Math.round((u * 4 * ppq) / unit);
    const lines = { vocal: SM.voiceLine(model, "vocal"), ins: SM.voiceLine(model, "ins") };
    const starts = lines.vocal.starts;
    // Meter changes where a bar's own M: starts one.
    let meterText = headerField(model, "M") || "4/4";
    const meterOf = (m) => { const t = m === "C" ? "4/4" : m === "C|" ? "2/2" : m; const [a, b] = t.split("/").map(Number); return { num: a || 4, den: b || 4 }; };
    const meters = [{ tick: 0, ...meterOf(meterText) }];
    model.bars.forEach((bar, b) => {
      if (bar.meter && b) { meterText = bar.meter.slice(2).trim(); meters.push({ tick: tick(starts[b]), ...meterOf(meterText) }); }
    });
    const keyName = headerField(model, "K").replace(/min$/, "m").replace(/maj$/, "").trim();
    const key = keyName in SHARPS ? { sharps: SHARPS[keyName], minor: /m$/.test(keyName) } : null;
    const notes = (v) => lines[v].notes.map((n) => ({ tick: tick(n.u0), ticks: Math.max(1, tick(n.u0 + n.dur) - tick(n.u0)), midi: n.midi, vel: 96 }));
    const vocal = notes("vocal");
    // A syllable on the note it is sung on; a word cut in syllables gets "-" like a karaoke file.
    const lyrics = [];
    syllables.forEach((s, g) => {
      const n = map[g];
      if (n == null || !vocal[n]) return;
      const text = s.text + (s.joined ? "-" : " ");
      const same = lyrics.find((l) => l.tick === vocal[n].tick);
      if (same) same.text = same.text.trimEnd() + text; else lyrics.push({ tick: vocal[n].tick, text });
    });
    const markers = [];
    for (const run of SM.sections(model)) if (run.label) markers.push({ tick: tick(starts[run.from]), text: run.label });
    model.bars.forEach((bar, b) => { for (const c of bar.chords || []) markers.push({ tick: tick(starts[b] + c.at), text: c.name }); });
    return write({
      ppq, bpm: tempoOf(model), meters, key,
      tracks: [
        { name: "Vocal", channel: 0, program: 54, notes: vocal, lyrics, markers },   // 54: synth voice
        { name: "Ins", channel: 1, program: 73, notes: notes("ins") },               // 73: flute
      ],
    });
  }

  // ---------------------------------------------------------------- notes in seconds → beat grid
  const TWO_PI = 2 * Math.PI;

  // How well onsets fall on a pulse of `period` seconds: |Σ w·e^(2πi t/P)| / Σw, and its phase.
  function pulse(onsets, period) {
    let re = 0, im = 0, sum = 0;
    for (const { t, w } of onsets) { re += w * Math.cos((TWO_PI * t) / period); im += w * Math.sin((TWO_PI * t) / period); sum += w; }
    const phase = ((Math.atan2(im, re) / TWO_PI) * period + period) % period;
    return { strength: sum ? Math.hypot(re, im) / sum : 0, phase };
  }

  // The tempo and the time of a beat that put the most notes on the grid. Longer notes count more
  // (held notes start on beats far more often than passing ones); tempos near 100 are likelier.
  function fitTempo(notes, { min = 60, max = 180 } = {}) {
    const onsets = notes.map((n) => ({ t: n.t0, w: Math.min(1, Math.max(0.2, (n.t1 - n.t0) / 0.5)) }));
    if (onsets.length < 4) return { bpm: 100, beat: onsets.length ? onsets[0].t : 0, strength: 0 };
    let best = null;
    for (let bpm = min; bpm <= max; bpm += 0.25) {
      const q = 60 / bpm;
      const quarter = pulse(onsets, q), eighth = pulse(onsets, q / 2), half = pulse(onsets, 2 * q);
      const prior = Math.exp(-0.5 * (Math.log2(bpm / 100) / 0.6) ** 2);
      const score = (0.5 * quarter.strength + 0.35 * eighth.strength + 0.15 * half.strength) * (0.7 + 0.3 * prior);
      if (!best || score > best.score) best = { bpm, score, beat: quarter.phase, strength: quarter.strength };
    }
    // A whole number of beats a minute (the score's Q:), the beat's phase fitted again.
    const bpm = Math.round(best.bpm);
    return { bpm, beat: pulse(onsets, 60 / bpm).phase, strength: best.strength };
  }

  // Where the template's own melody lies in the recording: the shift (and slight stretch) that
  // lays the most of its notes on the new notes at the same pitch class.
  function fitToTemplate(notes, reference) {
    if (!reference.length || !notes.length) return null;
    const pc = (m) => ((Math.round(m) % 12) + 12) % 12;
    const total = notes.reduce((s, n) => s + n.t1 - n.t0, 0);
    const overlap = (shift, scale) => {
      let sum = 0, j = 0;
      for (const r of reference) {
        const a = r.t0 * scale + shift, b = r.t1 * scale + shift;
        while (j < notes.length && notes[j].t1 <= a) j++;
        for (let k = j; k < notes.length && notes[k].t0 < b; k++) {
          if (pc(notes[k].midi) === pc(r.midi)) sum += Math.min(b, notes[k].t1) - Math.max(a, notes[k].t0);
        }
      }
      return sum;
    };
    let best = { shift: 0, scale: 1, score: overlap(0, 1) };
    for (let scale = 0.97; scale <= 1.0301; scale += 0.005) {
      for (let shift = -2; shift <= 2.0001; shift += 0.02) {
        const score = overlap(shift, scale);
        if (score > best.score + 1e-9) best = { shift, scale, score };
      }
    }
    // A finer look around the best one.
    const coarse = best;
    for (let scale = coarse.scale - 0.005; scale <= coarse.scale + 0.0051; scale += 0.001) {
      for (let shift = coarse.shift - 0.03; shift <= coarse.shift + 0.0301; shift += 0.005) {
        const score = overlap(shift, scale);
        if (score > best.score + 1e-9) best = { shift, scale, score };
      }
    }
    return { ...best, share: total ? best.score / total : 0 };
  }

  // A key from how long each pitch class sounds (Krumhansl–Kessler).
  const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const MAJOR_KEYS = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
  const MINOR_KEYS = ["Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm"];
  function guessKey(notes) {
    const hist = new Array(12).fill(0);
    for (const n of notes) hist[((Math.round(n.midi) % 12) + 12) % 12] += n.t1 - n.t0;
    const corr = (profile, tonic) => {
      const ys = hist.map((_, pc) => profile[(pc - tonic + 12) % 12]);
      const mx = hist.reduce((a, b) => a + b, 0) / 12, my = ys.reduce((a, b) => a + b, 0) / 12;
      let num = 0, dx = 0, dy = 0;
      for (let i = 0; i < 12; i++) { num += (hist[i] - mx) * (ys[i] - my); dx += (hist[i] - mx) ** 2; dy += (ys[i] - my) ** 2; }
      return dx && dy ? num / Math.sqrt(dx * dy) : 0;
    };
    let best = { key: "C", r: -2 };
    for (let t = 0; t < 12; t++) {
      if (corr(MAJOR, t) > best.r) best = { key: MAJOR_KEYS[t], r: corr(MAJOR, t) };
      if (corr(MINOR, t) > best.r) best = { key: MINOR_KEYS[t], r: corr(MINOR, t) };
    }
    return best.key;
  }

  // Sung notes (seconds) as score notes { u0, dur, midi } on a grid of `grid` units, one at a time.
  // perUnit: seconds per unit; origin: the time of unit 0.
  function snap(notes, { perUnit, origin, grid, breath, pitch = Math.round }) {
    const out = [];
    let dropped = 0;
    for (const n of [...notes].sort((a, b) => a.t0 - b.t0)) {
      let midi = pitch(n.midi);
      while (midi < 36) midi += 12;
      while (midi > 96) midi -= 12;
      const a = Math.round((n.t0 - origin) / perUnit / grid) * grid;
      let z = Math.round((n.t1 - origin) / perUnit / grid) * grid;
      if (a < 0) { dropped++; continue; }
      if (z <= a) z = a + grid;
      const last = out[out.length - 1];
      if (last && a <= last.u0) {
        // Two notes on one grid step: the longer one stays.
        if (z - a > last.dur) Object.assign(last, { midi, dur: z - last.u0 });
        else dropped++;
        continue;
      }
      if (last && last.u0 + last.dur > a) last.dur = a - last.u0;
      out.push({ u0: a, dur: z - a, midi });
    }
    // Short gaps inside a phrase are articulation, not rests: the note before is held up to the next.
    for (let i = 0; i + 1 < out.length; i++) {
      const gap = out[i + 1].u0 - (out[i].u0 + out[i].dur);
      if (gap > 0 && gap < breath) out[i].dur += gap;
    }
    // Neighbours on the same pitch with no gap that came from one long note cut in two stay two notes
    // (repeated syllables are sung that way); nothing more to merge.
    return { notes: out, dropped };
  }

  // Sung pitches as notes of the song's key. A singer is rarely in tune with A=440: the whole
  // recording's offset (the duration-weighted circular mean of how far each note is from its
  // semitone) is taken off first. Then a note that rounds out of the key but was sung toward a
  // note of the key (more than a fifth of a semitone that way) is that note of the key: a flat
  // Ab is not a G. Minor keys keep their raised seventh (the leading tone). keyName: "Bbm", "Eb".
  const PITCH_CLASS = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  function keyScale(keyName) {
    const m = /^([A-G])([#b]?)(m?)/.exec(keyName || "");
    if (!m) return null;
    const tonic = (PITCH_CLASS[m[1]] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + 12) % 12;
    const steps = m[3] ? [0, 2, 3, 5, 7, 8, 10, 11] : [0, 2, 4, 5, 7, 9, 11];
    return new Set(steps.map((s) => (tonic + s) % 12));
  }
  function tuning(notes) {
    let re = 0, im = 0;
    for (const n of notes) {
      const f = n.midi - Math.round(n.midi), w = n.t1 - n.t0;
      re += w * Math.cos(TWO_PI * f); im += w * Math.sin(TWO_PI * f);
    }
    return re || im ? Math.atan2(im, re) / TWO_PI : 0;
  }
  function pitcher(notes, keyName) {
    const offset = tuning(notes), scale = keyScale(keyName);
    const pc = (m) => ((m % 12) + 12) % 12;
    return (midi) => {
      const v = midi - offset, r = Math.round(v), f = v - r;
      if (!scale || scale.has(pc(r)) || Math.abs(f) <= 0.2) return r;
      const toward = r + Math.sign(f);
      return scale.has(pc(toward)) ? toward : r;
    };
  }

  const BLANK = (bpm, key) => `X:1\nT:\nM:4/4\nL:1/16\nQ:1/4=${bpm}\nV: Vocal clef=treble name="Vocal Melody" snm="Vocal"\nV: Ins clef=treble name="Ins Melody" snm="Inst."\nK:${key}\nV: Vocal\nZ|\nV: Ins\nZ|\n`;

  // notes: [{ t0, t1, midi }] in seconds. template: an ABC score to put them in (its tempo, meter,
  // chords and Ins stay; its Vocal is replaced), or none for a new 4/4 score at a fitted tempo.
  // Returns { abc, bpm, key, notes, dropped, report: { mode, shift, scale, share, strength } }.
  function toScore(notes, { template = null, bpm = null } = {}) {
    notes = notes.filter((n) => n.t1 > n.t0 && Number.isFinite(n.midi)).sort((a, b) => a.t0 - b.t0);
    if (!notes.length) throw new Error("Seste nota bulunamadı");
    let model, origin, perUnit, report;
    if (template) {
      model = SM.parse(template);
      const unit = SM.unitDenominator(model);
      perUnit = 60 / tempoOf(model) / (unit / 4);
      const reference = [...SM.voiceLine(model, "vocal").notes, ...SM.voiceLine(model, "ins").notes]
        .map((n) => ({ t0: n.u0 * perUnit, t1: (n.u0 + n.dur) * perUnit, midi: n.midi })).sort((a, b) => a.t0 - b.t0);
      const fit = fitToTemplate(notes, reference);
      if (fit && fit.share >= 0.15) {
        // Recording time = template time · scale + shift: the template's grid in recording time.
        perUnit *= fit.scale;
        origin = fit.shift;
        report = { mode: "template", shift: fit.shift, scale: fit.scale, share: fit.share };
      } else {
        // The template's melody does not match: its tempo, the beat from the notes.
        const q = 60 / tempoOf(model);
        origin = pulse(notes.map((n) => ({ t: n.t0, w: 1 })), q).phase;
        report = { mode: "template-tempo", share: fit ? fit.share : 0 };
      }
    } else {
      const fit = bpm ? { bpm: Math.round(bpm), beat: pulse(notes.map((n) => ({ t: n.t0, w: 1 })), 60 / Math.round(bpm)).phase, strength: null } : fitTempo(notes);
      const q = 60 / fit.bpm, bar = 4 * q;
      // The beat the first note starts on; the downbeat is the one of the four beats before it where
      // the most (and the longest) notes start on a bar line.
      const start = fit.beat + Math.floor((notes[0].t0 - fit.beat + q / 4) / q) * q;
      const onBar = (o) => notes.reduce((s, n) => {
        const x = (((n.t0 - o) % bar) + bar) % bar;
        return s + (Math.min(x, bar - x) < q / 8 ? Math.min(2, n.t1 - n.t0) : 0);
      }, 0);
      origin = start;
      for (let k = 1; k < 4; k++) if (onBar(start - k * q) > onBar(origin) * 1.15) origin = start - k * q;
      model = SM.parse(BLANK(fit.bpm, guessKey(notes)));
      perUnit = q / 4;
      report = { mode: "fitted", strength: fit.strength };
    }
    const unit = SM.unitDenominator(model);
    const grid = Math.max(1, unit / 16), breath = Math.max(1, unit / 8);
    const snapped = snap(notes, { perUnit, origin, grid, breath, pitch: pitcher(notes, headerField(model, "K")) });
    // The template's grid stretched onto the recording plays at another tempo than its Q: says
    // (SheetSage2 writes a whole number: 125 for a song sung at 126.3, a second and more of drift
    // by the end): the score's Q: is the tempo the notes were put on.
    if (report.mode === "template" && Math.abs(report.scale - 1) > 1e-9) {
      const bpm = Math.round(tempoOf(model) / report.scale);
      if (bpm !== Math.round(tempoOf(model))) model = { ...model, header: model.header.map((l) => (/^Q:/.test(l) ? `Q:1/4=${bpm}` : l)) };
    }
    const out = SM.writeLine({ ...model }, "vocal", snapped.notes);
    return { abc: SM.serialize(out).text, bpm: Math.round(tempoOf(out)), key: headerField(out, "K"), notes: snapped.notes.length, dropped: snapped.dropped,
      report: { ...report, origin, perUnit } };
  }

  // ---------------------------------------------------------------- MIDI → melody
  const MELODY_NAME = /vocal|voice|vokal|ses|melod|lead|sing|song|şarkı/i;

  // The melody track of a parsed file: one named like a voice, else the one with the most notes
  // (drums on channel 10 never). Chords inside it keep their top note.
  function melody(midi) {
    const usable = midi.tracks.filter((t) => t.notes.some((n) => n.channel !== 9));
    if (!usable.length) throw new Error("MIDI dosyasında nota yok");
    const named = usable.find((t) => MELODY_NAME.test(t.name) && !/^ins/i.test(t.name));
    const track = named || usable.slice().sort((a, b) => b.notes.length - a.notes.length)[0];
    const time = clock(midi);
    const notes = [];
    for (const n of track.notes) {
      if (n.channel === 9) continue;
      const last = notes[notes.length - 1];
      if (last && n.tick === last.tick) { if (n.midi > last.midi) Object.assign(last, n); continue; }
      notes.push({ ...n });
    }
    // On its own grid when nearly every start and end falls on a sixteenth.
    const sixteenth = midi.ppq / 4;
    const on = notes.filter((n) => Math.abs(n.tick / sixteenth - Math.round(n.tick / sixteenth)) < 0.08).length;
    const quantized = notes.length > 0 && on / notes.length >= 0.9;
    const ins = midi.tracks.find((t) => t !== track && /^ins/i.test(t.name));
    const asSeconds = (list) => list.map((n) => ({ t0: time(n.tick), t1: time(n.tick + n.ticks), midi: n.midi, tick: n.tick, ticks: n.ticks }));
    return { name: track.name, notes: asSeconds(notes), ins: ins ? asSeconds(ins.notes) : null, quantized, ppq: midi.ppq,
      bpm: Math.round(60e6 / midi.tempos[0].us), meter: midi.meters[0] || null, lyrics: track.lyrics };
  }

  // A MIDI file's melody as the Vocal of `abc` (the open eser tasarımı). A file on its own grid
  // goes in by beats (the score's tempo becomes the file's); an unquantized one (a recording's
  // transcription from another program) by time, fitted to the score's grid.
  function intoScore(abc, bytes) {
    const midi = parse(bytes);
    const line = melody(midi);
    if (!line.notes.length) throw new Error("MIDI dosyasında nota yok");
    let model = SM.parse(abc);
    if (line.quantized) {
      const unit = SM.unitDenominator(model);
      const toUnits = (tick) => Math.round((tick / line.ppq) * (unit / 4));
      const notes = (list) => {
        const out = [];
        for (const n of list) {
          let m = n.midi;
          while (m < 36) m += 12;
          while (m > 96) m -= 12;
          const u0 = toUnits(n.tick), u1 = Math.max(u0 + 1, toUnits(n.tick + n.ticks));
          const last = out[out.length - 1];
          if (last && u0 <= last.u0) continue;
          if (last && last.u0 + last.dur > u0) last.dur = u0 - last.u0;
          out.push({ u0, dur: u1 - u0, midi: m });
        }
        return out;
      };
      model = { ...model, header: model.header.map((l) => (l.startsWith("Q:") ? `Q:1/4=${line.bpm}` : l)) };
      if (!model.header.some((l) => l.startsWith("Q:"))) model.header.splice(model.header.findIndex((l) => l.startsWith("K:")), 0, `Q:1/4=${line.bpm}`);
      // The old Vocal goes; the new one starts from an empty line.
      const empty = (v) => SM.writeLine(model, v, []);
      model = SM.writeLine(empty("vocal"), "vocal", notes(line.notes));
      if (line.ins) model = SM.writeLine(SM.writeLine(model, "ins", []), "ins", notes(line.ins));
      return { abc: SM.serialize(model).text, mode: "beats", bpm: line.bpm, notes: line.notes.length, track: line.name, ins: !!line.ins };
    }
    const out = toScore(line.notes.map(({ t0, t1, midi: m }) => ({ t0, t1, midi: m })), { template: abc });
    return { abc: out.abc, mode: "time", bpm: out.bpm, notes: out.notes, track: line.name, ins: false, report: out.report };
  }

  return { parse, write, clock, fromScore, toScore, intoScore, melody, fitTempo, fitToTemplate, guessKey, snap, keyScale, tuning, pitcher };
})();

if (typeof module !== "undefined") module.exports = Midi;
