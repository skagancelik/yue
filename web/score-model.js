"use strict";
// The melody score (SheetSage2's native ABC dialect) as a list of bars, so the editor can change
// sections and voices bar by bar and write the score back in the same dialect YuE2 reads.
//
// Native layout: header up to K:, then groups of 1-4 bars. A group starts with "% label" lines
// when a section starts, then "V: Vocal" and "V: Ins", each with optional M:/K: lines (a meter or
// key change starts a group) and one music line. "Z" is a full-bar rest, "Z4" four of them.
//
// Chord symbols ("Am7", written in the Vocal line before the note or rest they start on) are kept
// apart from the notes: bar.chords = [{ at, name }], `at` in L: units from the bar's start. Every
// note operation works on chord-free bars; serialize writes the chords back at their places,
// splitting a note (tied) or a rest where a chord starts inside it.

const ScoreModel = (() => {
  const VOICES = ["vocal", "ins"];
  const VOICE_NAME = { vocal: "Vocal", ins: "Ins" };

  function splitBars(line, where) {
    if (!/\|$/.test(line) || /[:\[\]]\||\|[:\]]|\|\|/.test(line)) throw new Error(`${where}: desteklenmeyen ölçü çizgisi`);
    const bars = [];
    for (const bar of line.slice(0, -1).split("|")) {
      const rest = bar.match(/^((?:"[^"]*")*)Z(\d*)$/);
      if (rest) { for (let n = Number(rest[2] || 1); n > 0; n--) bars.push(n === Number(rest[2] || 1) ? rest[1] + "Z" : "Z"); continue; }
      if (!bar.trim()) throw new Error(`${where}: boş ölçü`);
      bars.push(bar);
    }
    return bars;
  }

  // A bar's text without its chord symbols, and the chords with the unit each one starts on.
  // Annotations ("^text", "_text" …) are not chords; they are dropped.
  function takeChords(text) {
    const chords = [];
    let out = "";
    for (const piece of text.split(/("[^"]*")/)) {
      const quoted = piece.match(/^"([^"]*)"$/);
      if (!quoted) { out += piece; continue; }
      const name = quoted[1].trim();
      if (!name || /^[\^_<>@]/.test(name)) continue;
      const before = out.trim();
      const at = !before || before === "Z" ? 0 : tokenize(before, 0).reduce((sum, t) => sum + t.dur, 0);
      chords.push({ at, name });
    }
    return { text: out.trim(), chords };
  }

  // A bar's text with its chords written in: each before the note or rest it starts on; one that
  // starts inside a note splits it (tied, so it still sounds once), inside a rest splits the rest.
  function withChords(text, chords, units) {
    if (!chords || !chords.length) return text;
    const tokens = text === "Z" ? [{ rest: true, dur: units, from: 0, to: 0 }] : tokenize(text, units);
    const todo = chords.filter((c) => c.at >= 0 && c.at < units).sort((a, b) => a.at - b.at);
    let out = "", u = 0, c = 0;
    for (const token of tokens) {
      const end = u + token.dur;
      const cuts = [u];
      let lead = "";
      while (c < todo.length && todo[c].at <= u) lead += `"${todo[c++].name}"`;
      const inside = [];
      while (c < todo.length && todo[c].at < end) { inside.push(todo[c]); cuts.push(todo[c++].at); }
      cuts.push(end);
      const lengths = cuts.slice(1).map((x, k) => x - cuts[k]).filter((d, k) => d > 0 || k === 0);
      if (token.rest) {
        out += lead + lengths.map((d, k) => (k ? `"${inside[k - 1].name}"` : "") + parts(d).map((p) => "z" + (p > 1 ? p : "")).join("")).join("");
      } else {
        const raw = text.slice(token.from, token.to).match(/^((?:\^\^|__|\^|_|=)?)([A-Ga-g][,']*)(\d*)(-?)$/);
        const [, acc, name] = raw;
        out += lead + lengths.map((d, k) => (k ? `"${inside[k - 1].name}"` : "") + parts(d).map((p, i) => (i || k ? name : acc + name) + (p > 1 ? p : "")).join("-")).join("-")
          + (token.tie ? "-" : "");
      }
      u = end;
    }
    return out;
  }

  // L: units of every bar (its meter's length).
  function barUnits(model) {
    const unit = Number((headerField(model, "L").split("/")[1]) || 8);
    let meter = headerField(model, "M") || "4/4";
    return model.bars.map((bar) => {
      if (bar.meter) meter = bar.meter.slice(2).trim();
      return unitsPerBar(meter, unit);
    });
  }

  // { header: [lines], bars: [{ vocal, ins, labels: [], meter, key, chords: [{ at, name }] }] }
  function parse(abc) {
    const lines = abc.replace(/\r/g, "").split("\n");
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const k = lines.findIndex((line) => /^K:/.test(line));
    if (k < 0) throw new Error("K: satırı yok");
    const header = lines.slice(0, k + 1);
    const bars = [];
    let labels = [], group = null, voice = null;
    const close = (n) => {
      if (!group) return;
      if (!group.vocal || !group.ins || group.vocal.length !== group.ins.length) throw new Error(`satır ${n}: Vocal ve Ins ölçü sayısı farklı`);
      group.vocal.forEach((vocal, i) => {
        const v = takeChords(vocal), s = takeChords(group.ins[i]);
        bars.push({
          vocal: v.text, ins: s.text, labels: i ? [] : group.labels,
          meter: i ? null : group.meter, key: i ? null : group.key,
          chords: [...v.chords, ...s.chords].sort((a, b) => a.at - b.at),
        });
      });
      group = null;
    };
    lines.slice(k + 1).forEach((line, i) => {
      const n = k + 2 + i;
      if (!line.trim()) return;
      const comment = line.match(/^%\s*(.*)$/);
      if (comment) { close(n); if (comment[1].trim()) labels.push(comment[1].trim()); return; }
      const v = line.match(/^V:\s*(\S+)\s*$/);
      if (v) {
        if (v[1] === "Vocal") { close(n); group = { labels, meter: null, key: null }; labels = []; voice = "vocal"; return; }
        if (v[1] === "Ins" && group && !group.ins) { voice = "ins"; return; }
        throw new Error(`satır ${n}: beklenmeyen ses "${v[1]}"`);
      }
      if (!group) throw new Error(`satır ${n}: ses satırından önce nota`);
      const field = line.match(/^([MK]):(.*)$/);
      if (field) {
        const name = field[1] === "M" ? "meter" : "key";
        if (voice === "vocal") group[name] = line;
        else if (group[name] !== line) throw new Error(`satır ${n}: Ins ile Vocal'ın ${field[1]}: değişimi farklı`);
        return;
      }
      if (/^[A-Za-z]:/.test(line)) throw new Error(`satır ${n}: desteklenmeyen alan "${line.slice(0, 2)}"`);
      if (group[voice]) throw new Error(`satır ${n}: bir seste iki nota satırı`);
      group[voice] = splitBars(line.trim(), `satır ${n}`);
    });
    close(lines.length);
    if (!bars.length) throw new Error("notada ölçü yok");
    // A bar that was all rest under its chords is a full-bar rest again.
    const model = { header, bars };
    const units = barUnits(model);
    bars.forEach((bar, b) => {
      if (!bar.chords.length) return;
      for (const voice of VOICES) {
        if (/^(z\d*)+$/.test(bar[voice]) && tokenize(bar[voice], units[b]).reduce((sum, t) => sum + t.dur, 0) === units[b]) bar[voice] = "Z";
      }
    });
    return model;
  }

  const isRest = (bar) => bar === "Z";
  const tiedOut = (bar) => /-\s*$/.test(bar);

  // annotate: draw section names over the staff and keep one token per bar (display copy only;
  // ranges then say where each bar's text is). Without it, full-rest runs are compressed (Z4).
  function serialize(model, { annotate = false } = {}) {
    const out = [...model.header];
    const ranges = [];   // { bar, voice, from, to }
    let length = out.reduce((sum, line) => sum + line.length + 1, 0);
    const push = (line) => { out.push(line); length += line.length + 1; };
    const units = barUnits(model);
    const text = (bar, index, voice) => (voice === "vocal" ? withChords(bar.vocal, bar.chords, units[index]) : bar[voice]);
    const groups = [];
    model.bars.forEach((bar, index) => {
      const last = groups[groups.length - 1];
      if (!last || last.length >= 4 || bar.labels.length || bar.meter || bar.key) groups.push([index]);
      else last.push(index);
    });
    for (const group of groups) {
      const first = model.bars[group[0]];
      for (const label of first.labels) push(`% ${label}`);
      for (const voice of VOICES) {
        push(`V: ${VOICE_NAME[voice]}`);
        if (first.meter) push(first.meter);
        if (first.key) push(first.key);
        let line = "";
        const spans = [];
        for (let g = 0; g < group.length; g++) {
          const index = group[g];
          const bar = model.bars[index];
          const own = text(bar, index, voice);
          if (!annotate && isRest(own)) {
            let run = 1;
            while (g + run < group.length && isRest(text(model.bars[group[g + run]], group[g + run], voice))) run++;
            line += (run > 1 ? `Z${run}` : "Z") + "|";
            g += run - 1;
            continue;
          }
          const label = annotate && voice === "vocal" && bar.labels.length ? `"^${bar.labels[bar.labels.length - 1]}"` : "";
          spans.push({ bar: index, from: line.length, label: label.length, text: label + own });
          line += label + own + "|";
        }
        // start: where the bar's own notes begin (after a section annotation).
        for (const span of spans) {
          ranges.push({ bar: span.bar, voice, from: length + span.from, start: length + span.from + span.label, to: length + span.from + span.text.length });
        }
        push(line);
      }
    }
    return { text: out.join("\n") + "\n", ranges };
  }

  // Section of every bar: the last label at or before it ("" before the first one).
  function sectionOf(model) {
    let current = "";
    return model.bars.map((bar) => (current = bar.labels.length ? bar.labels[bar.labels.length - 1] : current));
  }

  // [{ label, from, to, sung, pickup }]: runs of bars in one section; sung = has vocal notes.
  // Vocal notes only in the last bar, tied into the next section, are that section's pickup.
  function sections(model) {
    const names = sectionOf(model);
    const hasNotes = (bar) => !isRest(bar.vocal) && /[A-Ga-g]/.test(bar.vocal);
    const runs = [];
    model.bars.forEach((bar, index) => {
      const last = runs[runs.length - 1];
      if (!last || bar.labels.length) runs.push({ label: names[index], from: index, to: index, sung: false, pickup: false });
      runs[runs.length - 1].to = index;
    });
    runs.forEach((run, k) => {
      const notes = model.bars.slice(run.from, run.to + 1).map(hasNotes);
      const end = model.bars[run.to];
      run.pickup = k < runs.length - 1 && notes.lastIndexOf(true) === notes.length - 1 && notes.indexOf(true) === notes.length - 1 && tiedOut(end.vocal);
      run.sung = notes.includes(true) && !run.pickup;
    });
    return runs;
  }

  // Bars from..to as one section; the bar after keeps the section it was in.
  function setSection(model, from, to, label) {
    const before = sectionOf(model);
    const bars = model.bars.map((bar) => ({ ...bar, labels: [...bar.labels] }));
    if (to + 1 < bars.length && !bars[to + 1].labels.length) bars[to + 1].labels = before[to + 1] ? [before[to + 1]] : [];
    for (let i = from + 1; i <= to; i++) bars[i].labels = [];
    bars[from].labels = [label];
    // A label that repeats the section already running adds nothing.
    let current = "";
    for (const bar of bars) {
      if (bar.labels.length === 1 && bar.labels[0] === current) bar.labels = [];
      if (bar.labels.length) current = bar.labels[bar.labels.length - 1];
    }
    return { ...model, bars };
  }

  // A held note must not be cut between two voices. The range first shrinks, so a note tied
  // over its edge stays with the bars it is tied to (a pickup into the verse stays sung); only
  // a range made entirely of tied bars widens instead.
  function tieSafeRange(model, from, to) {
    const bars = model.bars;
    const tied = (i) => i >= 0 && i < bars.length - 1 && VOICES.some((v) => tiedOut(bars[i][v]));
    let a = from, b = to;
    while (a <= b && tied(a - 1)) a++;
    while (b >= a && tied(b)) b--;
    if (a <= b) return [a, b];
    while (tied(from - 1)) from--;
    while (tied(to)) to++;
    return [from, to];
  }

  // Vocal and Ins trade their notes in bars from..to (after widening over ties).
  function swapVoices(model, from, to) {
    [from, to] = tieSafeRange(model, from, to);
    const bars = model.bars.map((bar, i) => (i >= from && i <= to ? { ...bar, vocal: bar.ins, ins: bar.vocal } : bar));
    return { model: { ...model, bars }, from, to };
  }

  // ---- notes inside bars
  // Pitch rules of the native dialect: an accidental lasts to the end of the bar and applies to
  // that letter in every octave; an unmarked note continuing a tie over the barline keeps the
  // tied note's pitch. Durations are counted in L: units; only DURATIONS are written as one token,
  // other lengths are tied (notes) or chained (rests) parts, e.g. 10 = 8-2.

  const DURATIONS = [48, 32, 24, 16, 12, 8, 6, 4, 3, 2, 1];
  const LETTERS = "CDEFGAB";
  const NATURAL = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const KEY_SHARPS = {
    C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, "F#": 6, "C#": 7, F: -1, Bb: -2, Eb: -3, Ab: -4, Db: -5, Gb: -6, Cb: -7,
    Am: 0, Em: 1, Bm: 2, "F#m": 3, "C#m": 4, "G#m": 5, "D#m": 6, "A#m": 7, Dm: -1, Gm: -2, Cm: -3, Fm: -4, Bbm: -5, Ebm: -6, Abm: -7,
  };
  const ACCIDENTAL = { "^^": 2, "^": 1, "=": 0, "_": -1, "__": -2 };
  const ACCIDENTAL_TEXT = { 2: "^^", 1: "^", 0: "=", "-1": "_", "-2": "__" };

  // { C: 0, F: 1, … }: the alteration the key signature gives each letter.
  function keyAlters(line) {
    const name = (line || "").replace(/^K:\s*/, "").trim().replace(/min$/, "m").replace(/maj$/, "");
    if (!(name in KEY_SHARPS)) throw new Error(`desteklenmeyen ton "${name}"`);
    const count = KEY_SHARPS[name];
    const alters = Object.fromEntries([...LETTERS].map((l) => [l, 0]));
    for (let i = 0; i < Math.abs(count); i++) alters[(count > 0 ? "FCGDAEB" : "BEADGCF")[i]] = Math.sign(count);
    return alters;
  }

  // The key of a K: line: { tonic (pitch class), minor, flats (spell with flats) }.
  function keyInfo(line) {
    const name = (line || "").replace(/^K:\s*/, "").trim().replace(/min$/, "m").replace(/maj$/, "");
    if (!(name in KEY_SHARPS)) throw new Error(`desteklenmeyen ton "${name}"`);
    const m = name.match(/^([A-G])([#b]?)(m?)$/);
    return { tonic: (NATURAL[m[1]] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + 12) % 12, minor: m[3] === "m", flats: KEY_SHARPS[name] < 0 };
  }

  function headerField(model, name) {
    const line = model.header.find((l) => l.startsWith(name + ":"));
    return line ? line.slice(name.length + 1).trim() : "";
  }

  function unitsPerBar(meterText, unitDenominator) {
    const meter = meterText === "C" ? "4/4" : meterText === "C|" ? "2/2" : meterText;
    const [num, den] = meter.split("/").map(Number);
    return (num * unitDenominator) / den;
  }

  // Tokens of one bar's text: { rest, letter, octave, acc (explicit or null), dur, tie, from, to }.
  function tokenize(text, barUnits) {
    if (text === "Z") return [{ rest: true, dur: barUnits, tie: false, from: 0, to: 1 }];
    const tokens = [];
    const re = /(\^\^|__|\^|_|=)?([A-Ga-gz])([,']*)(\d*)(-?)/y;
    let at = 0;
    while (at < text.length) {
      re.lastIndex = at;
      const m = re.exec(text);
      if (!m) throw new Error(`desteklenmeyen işaret: "${text.slice(at, at + 6)}"`);
      const dur = m[4] ? Number(m[4]) : 1;
      if (!dur) throw new Error("sıfır süreli nota");
      if (m[2] === "z") {
        if (m[1] || m[3] || m[5]) throw new Error("susta perde işareti");
        tokens.push({ rest: true, dur, tie: false, from: at, to: re.lastIndex });
      } else {
        const lower = m[2] === m[2].toLowerCase();
        const octave = (lower ? 5 : 4) + [...m[3]].reduce((s, c) => s + (c === "'" ? 1 : -1), 0);
        tokens.push({ rest: false, letter: m[2].toUpperCase(), octave, acc: m[1] ? ACCIDENTAL[m[1]] : null, dur, tie: m[5] === "-", from: at, to: re.lastIndex });
      }
      at = re.lastIndex;
    }
    return tokens;
  }

  const midiOf = (letter, octave, alter) => 12 * (octave + 1) + NATURAL[letter] + alter;

  // Every bar of one voice as logical notes: a note tied to the same pitch inside the bar is one
  // note. { notes: [{ rest, midi, letter, octave, alter, dur, tieOut, contIn, from, to }], key,
  // units, error }. contIn: the first note continues the previous bar's tied note.
  function voiceNotes(model, voice) {
    const unit = Number((headerField(model, "L").split("/")[1]) || 8);
    let meter = headerField(model, "M") || "4/4";
    let keyLine = model.header.find((l) => l.startsWith("K:"));
    let carry = null;   // the tied-out note of the previous bar
    return model.bars.map((bar) => {
      if (bar.meter) meter = bar.meter.slice(2).trim();
      if (bar.key) keyLine = bar.key;
      const units = unitsPerBar(meter, unit);
      let key;
      try { key = keyAlters(keyLine); } catch (error) { carry = null; return { notes: [], units, error: error.message }; }
      try {
        const state = { ...key };
        const notes = [];
        tokenize(bar[voice], units).forEach((token, k) => {
          if (token.rest) {
            // Rests in a row are one silence (a rest of 5 is written z4z).
            const last = notes[notes.length - 1];
            if (last && last.rest) { last.dur += token.dur; last.to = token.to; return; }
            notes.push({ rest: true, dur: token.dur, from: token.from, to: token.to, tieOut: false, contIn: false });
            return;
          }
          const contIn = k === 0 && !!carry;
          let alter;
          if (token.acc !== null) { alter = token.acc; state[token.letter] = alter; }
          else if (contIn) alter = carry.midi - midiOf(token.letter, token.octave, 0);
          else alter = state[token.letter];
          const midi = midiOf(token.letter, token.octave, alter);
          if (contIn && midi !== carry.midi) throw new Error("bağlı nota farklı perdeye bağlanıyor");
          const last = notes[notes.length - 1];
          if (last && !last.rest && last.tieOut && last.midi === midi) {
            last.dur += token.dur; last.tieOut = token.tie; last.to = token.to;
          } else {
            if (last && !last.rest && last.tieOut) throw new Error("bağ farklı perdeye");
            notes.push({ rest: false, midi, letter: token.letter, octave: token.octave, alter, dur: token.dur, tieOut: token.tie, contIn, from: token.from, to: token.to });
          }
        });
        const total = notes.reduce((s, n) => s + n.dur, 0);
        if (total !== units) throw new Error(`ölçü süresi ${total}, olması gereken ${units}`);
        const end = notes[notes.length - 1];
        carry = end && !end.rest && end.tieOut ? end : null;
        return { notes, key, units };
      } catch (error) {
        carry = null;
        return { notes: [], key, units, error: error.message };
      }
    });
  }

  const parts = (dur) => {
    const out = [];
    for (const size of DURATIONS) while (dur >= size) { out.push(size); dur -= size; }
    return out;
  };

  // Spell a pitch in a key: the key's own letter first, then sharps in sharp keys (flats in flat keys).
  function spell(midi, key) {
    const flatKey = Object.values(key).some((a) => a < 0);
    const options = [];
    for (const letter of LETTERS) for (const alter of [0, 1, -1, 2, -2]) {
      const pc = (NATURAL[letter] + alter + 12) % 12;
      if (pc !== ((midi % 12) + 12) % 12) continue;
      const octave = Math.floor((midi - NATURAL[letter] - alter) / 12) - 1;
      const cost = (alter === key[letter] ? 0 : 2) + Math.abs(alter) * 2 + (alter === (flatKey ? -1 : 1) ? -1 : 0);
      options.push({ letter, octave, alter, cost });
    }
    options.sort((a, b) => a.cost - b.cost);
    return options[0];
  }

  // Bar text from logical notes, with accidentals written wherever any reading could differ:
  // the letter-wide state of the native dialect and abcjs's per-octave state both start from the key.
  function writeBar(notes, key, units) {
    if (notes.length === 1 && notes[0].rest && notes[0].dur === units) return "Z";
    const letterState = { ...key };
    const octaveState = {};
    let text = "";
    notes.forEach((note, k) => {
      if (note.rest) { text += parts(note.dur).map((d) => "z" + (d > 1 ? d : "")).join(""); return; }
      const { letter, octave, alter } = note;
      const name = (octave >= 5 ? letter.toLowerCase() : letter) + (octave >= 5 ? "'".repeat(octave - 5) : ",".repeat(4 - octave));
      const slot = letter + octave;
      const seen = slot in octaveState ? octaveState[slot] : key[letter];
      let acc = "";
      if (note.contIn && k === 0) {
        if (alter !== key[letter]) { acc = ACCIDENTAL_TEXT[alter]; octaveState[slot] = alter; }
      } else if (letterState[letter] !== alter || seen !== alter) {
        acc = ACCIDENTAL_TEXT[alter];
        letterState[letter] = alter;
        octaveState[slot] = alter;
      }
      text += parts(note.dur).map((d, i) => (i ? name : acc + name) + (d > 1 ? d : "")).join("-") + (note.tieOut ? "-" : "");
    });
    return text;
  }

  const copyNotes = (notes) => notes.map((n) => ({ ...n }));

  // One note operation. sel = { bar, note } (index into voiceNotes(model, voice)[bar].notes).
  // Returns { model, sel } or throws an Error with a message for the user.
  function editNote(model, voice, sel, op, arg) {
    const all = voiceNotes(model, voice);
    const info = all[sel.bar];
    if (info.error) throw new Error(`Bu ölçü düzenlenemiyor: ${info.error}`);
    const bars = new Map([[sel.bar, copyNotes(info.notes)]]);
    const get = (b) => {
      if (b < 0 || b >= all.length) return null;
      if (!bars.has(b)) { if (all[b].error) return null; bars.set(b, copyNotes(all[b].notes)); }
      return bars.get(b);
    };
    const notes = bars.get(sel.bar);
    let index = sel.note;
    const note = notes[index];
    if (!note) throw new Error("Nota bulunamadı");
    const step = arg && arg.step ? arg.step : 1;
    // Undo the ties into and out of a note that stops being one held sound.
    const cutTieIn = (n) => { if (n.contIn) { n.contIn = false; const prev = get(sel.bar - 1); if (prev) prev[prev.length - 1].tieOut = false; } };
    const cutTieOut = (n, b) => { if (n.tieOut) { n.tieOut = false; const next = get(b + 1); if (next && next[0]) next[0].contIn = false; } };
    const setPitch = (n, midi) => Object.assign(n, { midi }, spell(midi, all[sel.bar].key));

    if (op === "pitch") {
      if (note.rest) throw new Error("Sus işaretinin perdesi yok; önce notaya çevir");
      const midi = note.midi + arg.semitones;
      if (midi < 36 || midi > 96) throw new Error("Bu perde nota aralığının dışında");
      setPitch(note, midi);
      // A held note keeps one pitch over every barline it is tied across.
      for (let b = sel.bar, n = note; n.tieOut && get(b + 1); b++) { n = get(b + 1)[0]; Object.assign(n, { midi }, spell(midi, all[b + 1].key)); }
      for (let b = sel.bar, n = note; n.contIn && get(b - 1); b--) { const prev = get(b - 1); n = prev[prev.length - 1]; Object.assign(n, { midi }, spell(midi, all[b - 1].key)); }
    } else if (op === "longer") {
      const next = notes[index + 1];
      if (!next) {
        // Over the barline: the note goes on, tied, into the rest the next bar starts with.
        if (note.rest) throw new Error("Sus sonraki ölçüye uzatılamaz");
        if (note.tieOut) throw new Error("Nota zaten sonraki ölçüye bağlı; uzatmayı orada yap");
        const following = get(sel.bar + 1);
        if (!following) throw new Error("Son ölçü; daha fazla uzatılamaz");
        if (!following[0].rest) throw new Error("Sonraki ölçü notayla başlıyor; önce onu kısalt ya da sus yap");
        const take = Math.min(step, following[0].dur);
        following[0].dur -= take;
        if (!following[0].dur) following.splice(0, 1);
        following.unshift({ ...note, dur: take, contIn: true, tieOut: false });
        note.tieOut = true;
      } else {
        const take = Math.min(step, next.dur);
        next.dur -= take;
        note.dur += take;
        if (!next.dur) {
          if (!next.rest && next.tieOut) {
            if (!note.rest && note.midi === next.midi) note.tieOut = true;
            else cutTieOut(next, sel.bar);
          }
          notes.splice(index + 1, 1);
        }
      }
    } else if (op === "shorter") {
      if (note.dur <= step) throw new Error("Daha fazla kısaltılamaz; sus yapmayı ya da silmeyi dene");
      note.dur -= step;
      if (!note.rest) cutTieOut(note, sel.bar);
      const next = notes[index + 1];
      if (note.rest) { /* a shorter rest gives its time to a new rest anyway */ }
      if (next && next.rest) next.dur += step;
      else notes.splice(index + 1, 0, { rest: true, dur: step, tieOut: false, contIn: false });
    } else if (op === "rest") {
      if (note.rest) throw new Error("Zaten sus");
      cutTieIn(note);
      cutTieOut(note, sel.bar);
      notes[index] = { rest: true, dur: note.dur, tieOut: false, contIn: false };
    } else if (op === "note") {
      if (!note.rest) throw new Error("Zaten nota");
      // The new note starts on the pitch of the nearest note before it in this voice.
      let midi = null;
      for (let b = sel.bar, i = index - 1; b >= 0 && midi === null; b--, i = Infinity) {
        const list = b === sel.bar ? notes : (all[b].notes || []);
        for (let k = Math.min(i, list.length - 1); k >= 0; k--) if (!list[k].rest) { midi = list[k].midi; break; }
      }
      notes[index] = setPitch({ rest: false, dur: note.dur, tieOut: false, contIn: false }, midi === null ? 71 : midi);
    } else if (op === "place") {
      // A new note inside a rest: arg.offset units after the rest starts, arg.dur long (as much as
      // the rest has room for), at arg.midi.
      if (!note.rest) throw new Error("Burada zaten nota var");
      const offset = arg.offset || 0;
      const dur = Math.min(arg.dur || step, note.dur - offset);
      if (offset < 0 || dur <= 0) throw new Error("Nota bu susun içine sığmıyor");
      if (arg.midi < 36 || arg.midi > 96) throw new Error("Bu perde nota aralığının dışında");
      const parts = [];
      if (offset) parts.push({ rest: true, dur: offset, tieOut: false, contIn: false });
      parts.push(setPitch({ rest: false, dur, tieOut: false, contIn: false }, arg.midi));
      if (note.dur - offset - dur) parts.push({ rest: true, dur: note.dur - offset - dur, tieOut: false, contIn: false });
      notes.splice(index, 1, ...parts);
      if (offset) index++;
    } else if (op === "split") {
      if (note.dur < 2) throw new Error("Bu nota bölünemeyecek kadar kısa");
      const first = Math.ceil(note.dur / 2);
      const second = { ...note, dur: note.dur - first, contIn: false };
      Object.assign(note, { dur: first, tieOut: false });
      notes.splice(index + 1, 0, second);
    } else if (op === "merge") {
      const next = notes[index + 1];
      if (!next) throw new Error("Ölçünün son notası; birleşecek sonraki nota yok");
      note.dur += next.dur;
      if (!note.rest && !next.rest && next.midi === note.midi) note.tieOut = next.tieOut;
      else { cutTieOut(next, sel.bar); if (!note.rest) cutTieOut(note, sel.bar); }
      notes.splice(index + 1, 1);
    } else {
      throw new Error(`bilinmeyen işlem ${op}`);
    }

    // Neighbouring rests become one; then each touched bar is written back.
    for (const list of bars.values()) {
      for (let k = list.length - 1; k > 0; k--) {
        if (list[k].rest && list[k - 1].rest) { list[k - 1].dur += list[k].dur; list.splice(k, 1); if (k <= index && list === notes) index--; }
      }
    }
    const next = model.bars.map((bar, b) => {
      if (!bars.has(b)) return bar;
      const list = bars.get(b);
      if (list.reduce((s, n) => s + n.dur, 0) !== all[b].units) throw new Error("iç hata: ölçü süresi bozuldu");
      return { ...bar, [voice]: writeBar(list, all[b].key, all[b].units) };
    });
    const out = { ...model, bars: next };
    index = Math.max(0, Math.min(index, bars.get(sel.bar).length - 1));
    return { model: out, sel: { bar: sel.bar, note: index } };
  }

  // A note moved: the note of `voice` that starts at unit u0 (with every bar it is held over) goes
  // to start at unit `to`, at `midi`; where it was becomes rest. Its new place must be silent; over
  // a barline it is tied. Returns { model, sel } or throws an Error with a message for the user.
  function moveNote(model, voice, u0, to, midi) {
    const all = voiceNotes(model, voice);
    const starts = [];
    let total = 0;
    for (const bar of all) { starts.push(total); total += bar.units; }
    const bars = new Map();
    const get = (b) => {
      if (all[b].error) throw new Error(`Bu ölçü düzenlenemiyor: ${all[b].error}`);
      if (!bars.has(b)) bars.set(b, copyNotes(all[b].notes));
      return bars.get(b);
    };
    const joinRests = (list) => {
      for (let k = list.length - 1; k > 0; k--) if (list[k].rest && list[k - 1].rest) { list[k - 1].dur += list[k].dur; list.splice(k, 1); }
    };
    const barOf = (u) => starts.findIndex((s, b) => s <= u && u < s + all[b].units);

    // The note, silenced part by part.
    let b = barOf(u0), k = -1;
    if (b >= 0) for (let i = 0, x = starts[b]; i < all[b].notes.length; x += all[b].notes[i].dur, i++) if (x === u0) k = i;
    const first = b >= 0 && k >= 0 ? all[b].notes[k] : null;
    if (!first || first.rest || first.contIn) throw new Error("Nota bulunamadı");
    if (midi < 36 || midi > 96) throw new Error("Bu perde nota aralığının dışında");
    let dur = 0;
    for (;;) {
      const list = get(b), part = list[k];
      dur += part.dur;
      list[k] = { rest: true, dur: part.dur, tieOut: false, contIn: false };
      if (!part.tieOut || b + 1 >= all.length) break;
      b++; k = 0;
    }
    if (to < 0 || to + dur > total) throw new Error("Nota şarkının dışına taşınamaz");

    // The new place, bar by bar.
    let at = to, left = dur;
    const firstBar = barOf(to);
    for (b = firstBar; left > 0; b++) {
      const list = get(b);
      joinRests(list);
      const offset = at - starts[b], len = Math.min(left, all[b].units - offset);
      let x = 0, i = 0;
      while (i < list.length && x + list[i].dur <= offset) x += list[i++].dur;
      const rest = list[i];
      if (!rest || !rest.rest || x + rest.dur < offset + len) throw new Error("Orada başka nota var; nota yalnız boş yere taşınır");
      const parts = [];
      if (offset > x) parts.push({ rest: true, dur: offset - x, tieOut: false, contIn: false });
      parts.push(Object.assign({ rest: false, dur: len, tieOut: left > len, contIn: b !== firstBar, midi }, spell(midi, all[b].key)));
      if (x + rest.dur > offset + len) parts.push({ rest: true, dur: x + rest.dur - offset - len, tieOut: false, contIn: false });
      list.splice(i, 1, ...parts);
      at += len; left -= len;
    }

    for (const list of bars.values()) joinRests(list);
    const next = model.bars.map((bar, n) => {
      if (!bars.has(n)) return bar;
      const list = bars.get(n);
      if (list.reduce((s, x) => s + x.dur, 0) !== all[n].units) throw new Error("iç hata: ölçü süresi bozuldu");
      return { ...bar, [voice]: writeBar(list, all[n].key, all[n].units) };
    });
    let note = 0;
    for (let x = starts[firstBar], list = bars.get(firstBar); x < to; x += list[note++].dur);
    return { model: { ...model, bars: next }, sel: { bar: firstBar, note } };
  }

  // ---- a voice on one time axis
  // [{ u0, dur, midi }]: the voice's notes from the start of the song in units (a held note whole),
  // with where each bar starts. Throws when a bar cannot be read.
  function voiceLine(model, voice) {
    const all = voiceNotes(model, voice);
    const bad = all.find((bar) => bar.error);
    if (bad) throw new Error(`Bu ölçü düzenlenemiyor: ${bad.error}`);
    const starts = [], notes = [];
    let u = 0;
    for (const bar of all) {
      starts.push(u);
      for (const n of bar.notes) {
        if (!n.rest) {
          if (n.contIn && notes.length) notes[notes.length - 1].dur += n.dur;
          else notes.push({ u0: u, dur: n.dur, midi: n.midi });
        }
        u += n.dur;
      }
    }
    return { notes, starts, total: u, all };
  }

  // The voice written from notes on one axis (they must not overlap). Bars needed past the end are
  // added as full rests in both voices; only bars whose notes changed are written again.
  function writeLine(model, voice, notes) {
    const { starts, total, all } = voiceLine(model, voice);
    notes = notes.map((n) => ({ ...n })).sort((a, b) => a.u0 - b.u0);
    notes.forEach((n, i) => {
      if (n.u0 < 0) throw new Error("Nota şarkının başından önceye gidemez");
      if (n.midi < 36 || n.midi > 96) throw new Error("Bu perde nota aralığının dışında");
      if (i && notes[i - 1].u0 + notes[i - 1].dur > n.u0) throw new Error("Notalar üst üste biniyor");
    });
    const end = notes.length ? notes[notes.length - 1].u0 + notes[notes.length - 1].dur : 0;
    const bars = model.bars.slice();
    const last = all[all.length - 1];
    let length = total;
    while (length < end) {
      bars.push({ vocal: "Z", ins: "Z", labels: [], meter: null, key: null });
      all.push({ notes: [{ rest: true, dur: last.units, tieOut: false, contIn: false }], key: last.key, units: last.units });
      starts.push(length);
      length += last.units;
    }
    let i = 0;
    const out = bars.map((bar, b) => {
      const s = starts[b], e = s + all[b].units;
      const list = [];
      let at = s;
      const rest = (to) => { if (to > at) list.push({ rest: true, dur: to - at, tieOut: false, contIn: false }); at = Math.max(at, to); };
      while (i > 0 && notes[i - 1].u0 + notes[i - 1].dur > s) i--;
      for (; i < notes.length && notes[i].u0 < e; i++) {
        const n = notes[i], a = Math.max(n.u0, s), z = Math.min(n.u0 + n.dur, e);
        if (z <= s) continue;
        rest(a);
        list.push(Object.assign({ rest: false, dur: z - a, midi: n.midi, contIn: n.u0 < s, tieOut: n.u0 + n.dur > e }, spell(n.midi, all[b].key)));
        at = z;
      }
      rest(e);
      const old = all[b].notes;
      const same = old.length === list.length && old.every((o, k) => o.rest === list[k].rest && o.dur === list[k].dur
        && (o.rest || (o.midi === list[k].midi && !!o.tieOut === list[k].tieOut && !!o.contIn === list[k].contIn)));
      return same ? bar : { ...bar, [voice]: writeBar(list, all[b].key, all[b].units) };
    });
    return { ...model, bars: out };
  }

  // Where the note starting at unit u0 of `voice` is: { bar, note } (for the editor's selection).
  function noteAt(model, voice, u0) {
    const { all, starts } = voiceLine(model, voice);
    for (let b = 0; b < all.length; b++) {
      let x = starts[b];
      for (let k = 0; k < all[b].notes.length; k++) {
        const n = all[b].notes[k];
        if (x === u0 && !n.rest && !n.contIn) return { bar: b, note: k };
        x += n.dur;
      }
    }
    return null;
  }

  // The note at u0 and everything after it in `voice` moved by `by` units (both ways); before it
  // there must be room. Returns { model, sel }.
  function shiftFrom(model, voice, u0, by) {
    const { notes } = voiceLine(model, voice);
    const at = notes.findIndex((n) => n.u0 === u0);
    if (at < 0) throw new Error("Nota bulunamadı");
    const before = at > 0 ? notes[at - 1].u0 + notes[at - 1].dur : 0;
    if (u0 + by < before) throw new Error(at > 0 ? "Önceki notaya dayandı; daha fazla geri öteleyemez" : "Şarkının başına dayandı");
    const next = notes.map((n, i) => (i >= at ? { ...n, u0: n.u0 + by } : n));
    const out = writeLine(model, voice, next);
    return { model: out, sel: noteAt(out, voice, u0 + by) };
  }

  // The note at u0 of `voice` made to sound from `start` to `end` (one edge moved).
  //   "ripple": what comes after moves with its end (a longer note pushes it on, a shorter one
  //     pulls it back); a start moved onto the note before pushes the note and the rest on instead.
  //   "plain": nothing else moves; the new place must be free.
  //   "overlap": nothing else moves; the note goes to the other voice, sounding together with the
  //     notes it now covers (that voice must be free there).
  // Returns { model, sel: { voice, bar, note } }.
  function resizeNote(model, voice, u0, start, end, mode) {
    const { notes } = voiceLine(model, voice);
    const at = notes.findIndex((n) => n.u0 === u0);
    if (at < 0) throw new Error("Nota bulunamadı");
    const note = notes[at], u1 = note.u0 + note.dur;
    if (end - start < 1) throw new Error("Daha fazla kısaltılamaz");
    const next = notes.map((n) => ({ ...n }));
    let target = voice, placedAt = start;
    if (mode === "ripple") {
      const before = at > 0 ? notes[at - 1].u0 + notes[at - 1].dur : 0;
      const push = Math.max(0, before - start) + (end - u1);
      placedAt = start + Math.max(0, before - start);
      next[at] = { ...note, u0: placedAt, dur: end - start };
      for (let i = at + 1; i < next.length; i++) next[i].u0 += push;
    } else if (mode === "plain") {
      next[at] = { ...note, u0: start, dur: end - start };
    } else if (mode === "overlap") {
      const other = voice === "vocal" ? "ins" : "vocal";
      const others = voiceLine(model, other).notes;
      if (others.some((n) => n.u0 < end && start < n.u0 + n.dur)) {
        throw new Error(`İki ses de dolu: ${other === "ins" ? "Enstrüman" : "Vokal"} sesinde burada nota var; üçüncü bir nota üst üste binemez`);
      }
      next.splice(at, 1);
      model = writeLine(model, other, [...others, { u0: start, dur: end - start, midi: note.midi }]);
      target = other;
    } else {
      throw new Error(`bilinmeyen kip ${mode}`);
    }
    const out = writeLine(model, voice, next);
    const sel = noteAt(out, target, placedAt);
    return { model: out, sel: sel && { voice: target, ...sel } };
  }

  // A new note `dur` long at `midi` put in front of the note at u0, which moves on with everything
  // after it. Returns { model, sel }.
  function insertBefore(model, voice, u0, dur, midi) {
    const { notes } = voiceLine(model, voice);
    const at = notes.findIndex((n) => n.u0 === u0);
    if (at < 0) throw new Error("Nota bulunamadı");
    const next = notes.map((n, i) => (i >= at ? { ...n, u0: n.u0 + dur } : n));
    next.splice(at, 0, { u0, dur, midi });
    const out = writeLine(model, voice, next);
    return { model: out, sel: noteAt(out, voice, u0) };
  }

  // ---- quick corrections (the editor's key pad): only the note and the ones touching it change, so
  // the rest of the song stays on its beats. Each returns { model, sel, … } or throws a message.
  const unitDenominator = (model) => Number((headerField(model, "L").split("/")[1]) || 8);
  const sixteenthOf = (model) => Math.max(1, Math.floor(unitDenominator(model) / 16));
  function lineAt(model, voice, u0) {
    const { notes } = voiceLine(model, voice);
    const at = notes.findIndex((n) => n.u0 === u0);
    if (at < 0) throw new Error("Nota bulunamadı");
    return { notes: notes.map((n) => ({ ...n })), at };
  }
  const written = (model, voice, notes, u0) => {
    const out = writeLine(model, voice, notes);
    return { model: out, sel: noteAt(out, voice, u0), u0 };
  };

  // The note at u0 starts `by` units later (or earlier, by < 0). Notes that touched stay touching:
  // the one before is lengthened or shortened up to it, and its own end stays where the next one
  // starts; in front of a rest the note moves whole.
  function nudgeNote(model, voice, u0, by) {
    const { notes, at } = lineAt(model, voice, u0);
    const least = sixteenthOf(model);
    const note = notes[at], prev = notes[at - 1], next = notes[at + 1];
    const end = note.u0 + note.dur, to = u0 + by;
    if (to < 0) throw new Error("Şarkının başına dayandı");
    const touchedPrev = prev && prev.u0 + prev.dur === u0;
    if (prev && (touchedPrev || prev.u0 + prev.dur > to)) {
      if (to - prev.u0 < Math.min(least, prev.dur)) throw new Error("Önceki notaya dayandı; daha fazla geri gidemez");
      prev.dur = to - prev.u0;
    }
    let z = end + by;
    if (next && next.u0 === end) z = end;
    else if (next && z > next.u0) z = next.u0;
    if (z - to < Math.min(least, note.dur)) {
      // Too short to give up its start: it moves whole and the next note starts later instead.
      z = end + by;
      if (!next || next.u0 + next.dur - z < least) throw new Error("Sonraki notaya dayandı; adımı küçült ya da «Devamıyla»yı aç");
      next.dur -= z - next.u0;
      next.u0 = z;
    }
    Object.assign(note, { u0: to, dur: z - to });
    return written(model, voice, notes, to);
  }

  // How much a note `dur` long really changes when it is asked to by `by`: a note no longer than the
  // step is halved instead, down to a sixteenth, and grows back to the step first. 0 = no shorter.
  function lengthStep(model, dur, by) {
    const least = sixteenthOf(model);
    if (by > 0) return dur < by ? by - dur : by;
    if (dur + by >= least) return by;
    return Math.min(0, Math.max(least, Math.floor(dur / 2 / least) * least) - dur);
  }

  // The note at u0 ends `by` units later or earlier. Longer over the next note, that one starts later
  // (trimmed: true); shorter leaves a rest.
  function stretchNote(model, voice, u0, by) {
    const { notes, at } = lineAt(model, voice, u0);
    const least = sixteenthOf(model);
    const note = notes[at], next = notes[at + 1];
    if (note.dur + by < Math.min(least, note.dur) || note.dur + by < 1) throw new Error("Daha fazla kısaltılamaz");
    note.dur += by;
    const end = note.u0 + note.dur;
    let trimmed = false;
    if (next && next.u0 < end) {
      if (next.u0 + next.dur - end < least) throw new Error("Sonraki nota çok kısalır; onunla birleştir ya da «Devamıyla»yı aç");
      next.dur -= end - next.u0;
      next.u0 = end;
      trimmed = true;
    }
    return { ...written(model, voice, notes, u0), trimmed };
  }

  // The notes of `voice` from the first to the last of `u0s` made one, at the first one's pitch;
  // with one note, it and the next. `gone`: how many notes went into it.
  function joinNotes(model, voice, u0s) {
    const { notes, at } = lineAt(model, voice, Math.min(...u0s));
    const last = u0s.length > 1 ? notes.findIndex((n) => n.u0 === Math.max(...u0s)) : at + 1;
    if (!notes[last]) throw new Error("Birleşecek sonraki nota yok");
    notes[at].dur = notes[last].u0 + notes[last].dur - notes[at].u0;
    notes.splice(at + 1, last - at);
    return { ...written(model, voice, notes, notes[at].u0), gone: last - at };
  }

  // The note at u0 made two of the same pitch, cut in its middle (on the sixteenth grid when it can).
  function splitNote(model, voice, u0) {
    const { notes, at } = lineAt(model, voice, u0);
    const note = notes[at], grid = sixteenthOf(model);
    if (note.dur < 2) throw new Error("Bu nota bölünemeyecek kadar kısa");
    const half = Math.max(1, note.dur >= 2 * grid ? Math.round(note.dur / 2 / grid) * grid : Math.floor(note.dur / 2));
    notes.splice(at + 1, 0, { u0: u0 + half, dur: note.dur - half, midi: note.midi });
    note.dur = half;
    return written(model, voice, notes, u0);
  }

  // A new note right after the note at u0, `dur` long, in the silence that follows it (as much as
  // there is); null when the next note follows at once.
  function addAfter(model, voice, u0, dur) {
    const { notes, at } = lineAt(model, voice, u0);
    const from = notes[at].u0 + notes[at].dur, next = notes[at + 1];
    const total = voiceLine(model, voice).total;
    const room = (next ? next.u0 : Math.max(total, from + dur)) - from;
    if (room < 1) return null;
    notes.splice(at + 1, 0, { u0: from, dur: Math.min(dur, room), midi: notes[at].midi });
    return written(model, voice, notes, from);
  }

  // The notes of `voice` starting on the units in `u0s` taken out; rests take their place.
  function removeNotes(model, voice, u0s) {
    const drop = new Set(u0s);
    const { notes } = voiceLine(model, voice);
    return writeLine(model, voice, notes.filter((n) => !drop.has(n.u0)));
  }

  // The notes of both voices starting on the units in `pick` ({ vocal: [u0], ins: [u0] }) as a clip:
  // { length, vocal: [{ off, dur, midi }], ins: […] }, offsets from the first note's start and
  // `length` up to the last note's end.
  function clipNotes(model, pick) {
    const taken = {};
    for (const voice of VOICES) {
      const want = new Set(pick[voice] || []);
      taken[voice] = voiceLine(model, voice).notes.filter((n) => want.has(n.u0));
    }
    const all = [...taken.vocal, ...taken.ins];
    if (!all.length) return null;
    const from = Math.min(...all.map((n) => n.u0)), to = Math.max(...all.map((n) => n.u0 + n.dur));
    const clip = { length: to - from };
    for (const voice of VOICES) clip[voice] = taken[voice].map((n) => ({ off: n.u0 - from, dur: n.dur, midi: n.midi }));
    // The chords starting under the clip go with it.
    clip.chords = chordLine(model).filter((c) => c.u >= from && c.u < to).map((c) => ({ off: c.u - from, name: c.name }));
    return clip;
  }

  // Every chord on the song's time axis: [{ u, name }].
  function chordLine(model) {
    const units = barUnits(model);
    const out = [];
    let u = 0;
    model.bars.forEach((bar, b) => {
      for (const c of bar.chords || []) out.push({ u: u + c.at, name: c.name });
      u += units[b];
    });
    return out;
  }

  // The chords put back into the bars from one time axis (those past the end are dropped).
  function placeChords(model, line) {
    const units = barUnits(model);
    let u = 0;
    const bars = model.bars.map((bar, b) => {
      const s = u, e = u + units[b];
      u = e;
      const chords = line.filter((c) => c.u >= s && c.u < e).sort((x, y) => x.u - y.u).map((c) => ({ at: c.u - s, name: c.name }));
      return (bar.chords || []).length || chords.length ? { ...bar, chords } : bar;
    });
    return { ...model, bars };
  }

  const hasChords = (model) => model.bars.some((bar) => (bar.chords || []).length);
  const withoutChords = (model) => ({ ...model, bars: model.bars.map((bar) => ((bar.chords || []).length ? { ...bar, chords: [] } : bar)) });

  // A clip put in at unit `at`, its first note there, making room: everything from `at` on, in both
  // voices, moves on by the clip's length. A note sounding across `at` moves on whole (the clip goes
  // in front of it). Returns { model, at } (where the clip went in).
  function pasteNotes(model, at, clip) {
    const lines = {};
    for (const voice of VOICES) lines[voice] = voiceLine(model, voice).notes;
    for (;;) {
      const across = [...lines.vocal, ...lines.ins].find((n) => n.u0 < at && at < n.u0 + n.dur);
      if (!across) break;
      at = across.u0;
    }
    const chords = chordLine(model).map((c) => (c.u >= at ? { ...c, u: c.u + clip.length } : c))
      .concat((clip.chords || []).map((c) => ({ u: at + c.off, name: c.name })));
    let out = model;
    for (const voice of VOICES) {
      const next = lines[voice].map((n) => (n.u0 >= at ? { ...n, u0: n.u0 + clip.length } : n));
      for (const c of clip[voice]) next.push({ u0: at + c.off, dur: c.dur, midi: c.midi });
      out = writeLine(out, voice, next);
    }
    // The harmony moves on with the music after the paste; a pasted chord replaces one at its place.
    const placed = new Map();
    for (const c of chords) placed.set(c.u, c);
    return { model: placeChords(out, [...placed.values()]), at };
  }

  // The notes starting on the units in `pick` ({ vocal: [u0], ins: [u0] }) moved `by` units and
  // `semitones` up, each in its voice. They overwrite what they land on: a note they cover goes, one
  // they cover part of keeps the rest. Returns { model, overwritten } (notes cut or gone).
  function moveNotes(model, pick, by, semitones = 0) {
    let out = model, overwritten = 0;
    for (const voice of VOICES) {
      const want = new Set(pick[voice] || []);
      if (!want.size) continue;
      const { notes } = voiceLine(out, voice);
      const moved = notes.filter((n) => want.has(n.u0)).map((n) => ({ u0: n.u0 + by, dur: n.dur, midi: n.midi + semitones }));
      if (moved.some((n) => n.u0 < 0)) throw new Error("Notalar şarkının başından önceye gidemez");
      let rest = notes.filter((n) => !want.has(n.u0));
      for (const m of moved) {
        const a = m.u0, b = m.u0 + m.dur;
        rest = rest.flatMap((n) => {
          const s = n.u0, e = n.u0 + n.dur;
          if (e <= a || s >= b) return [n];
          overwritten++;
          const parts = [];
          if (s < a) parts.push({ ...n, dur: a - s });
          if (e > b) parts.push({ ...n, u0: b, dur: e - b });
          return parts;
        });
      }
      out = writeLine(out, voice, [...rest, ...moved]);
    }
    return { model: out, overwritten };
  }

  // Silence of both voices from unit `from` to `to` taken out: everything after it moves back by
  // that much, the chords and section labels with it (a label lands on the bar nearest to where its
  // music now starts). The song gets shorter by whole bars when it can. Returns { model, barMap }
  // (old bar → new bar, for the tracks).
  function removeSpan(model, from, to) {
    const len = to - from;
    if (!(len > 0)) throw new Error("Silinecek boşluk yok");
    const lines = Object.fromEntries(VOICES.map((v) => [v, voiceLine(model, v).notes]));
    if ([...lines.vocal, ...lines.ins].some((n) => n.u0 < to && from < n.u0 + n.dur)) throw new Error("Burada nota var; yalnız iki sesin de sustuğu yer silinebilir");
    const unit = Number((headerField(model, "L").split("/")[1]) || 8);
    const m = unitsPerBar(headerField(model, "M") || "4/4", unit);
    const units = barUnits(model);
    const starts = [];
    units.reduce((u, n) => { starts.push(u); return u + n; }, 0);
    const total = starts[starts.length - 1] + units[units.length - 1];
    const f = (u) => (u >= to ? u - len : u > from ? from : u);
    const count = Math.max(1, Math.ceil(f(total) / m));
    const bars = Array.from({ length: count }, () => ({ vocal: "Z", ins: "Z", labels: [], meter: null, key: null, chords: [] }));
    const barMap = starts.map((u) => Math.min(count - 1, Math.round(f(u) / m)));
    model.bars.forEach((bar, b) => {
      const into = bars[barMap[b]];
      into.labels.push(...bar.labels);
      if (bar.key) into.key = bar.key;
    });
    let out = { header: model.header, bars };
    for (const voice of VOICES) out = writeLine(out, voice, lines[voice].map((n) => ({ ...n, u0: f(n.u0) })));
    out = placeChords(out, chordLine(model).filter((c) => c.u < from || c.u >= to).map((c) => ({ ...c, u: f(c.u) })));
    return { model: out, barMap };
  }

  // ---- tidying a transcribed score for YuE2
  // A bar whose meter differs from the song's (a lone 2/4 in a 4/4 song) is folded away: enough
  // silence of both voices around it is cut (or rests added) for the song to be in one meter again;
  // sections, keys and chords keep their places. Returns { model, fixed, barMap } (old bar → new).
  function evenMeter(model) {
    const unit = Number((headerField(model, "L").split("/")[1]) || 8);
    const m = unitsPerBar(headerField(model, "M") || "4/4", unit);
    const units = barUnits(model);
    const starts = [];
    units.reduce((u, n) => { starts.push(u); return u + n; }, 0);
    const total = starts[starts.length - 1] + units[units.length - 1];
    const lines = Object.fromEntries(VOICES.map((v) => [v, voiceLine(model, v).notes]));
    const busy = [...lines.vocal, ...lines.ins].map((n) => [n.u0, n.u0 + n.dur]).sort((a, b) => a[0] - b[0]);
    // Silent spans of both voices: [from, to).
    const silent = [];
    let at = 0;
    for (const [a, z] of busy) { if (a > at) silent.push([at, a]); at = Math.max(at, z); }
    if (total > at) silent.push([at, total]);
    // Held spans: from a beat (or half the way) after a note starts to the next start in either voice.
    const onsets = [...new Set([...lines.vocal, ...lines.ins].map((n) => n.u0))].sort((a, b) => a - b);
    const beat = unit / 4;
    const held = onsets.map((o, k) => {
      const next = k + 1 < onsets.length ? onsets[k + 1] : Math.max(...[...lines.vocal, ...lines.ins].filter((n) => n.u0 === o).map((n) => n.u0 + n.dur));
      return [o + Math.max(beat, Math.ceil((next - o) / 2)), next];
    }).filter(([a, z]) => z > a);
    const edits = [];   // { at, by }: by < 0 cuts [at, at - by), by > 0 adds rests at `at`
    let fixed = 0;
    for (let b = 0; b < units.length; b++) {
      if (units[b] === m) continue;
      let e = b;
      while (e + 1 < units.length && units[e + 1] !== m) e++;
      const from = starts[b], to = starts[e] + units[e], r = (to - from) % m;
      const lo = b > 0 ? from - units[b - 1] : from, hi = Math.min(total, to + m);
      b = e;
      if (!r) continue;
      fixed++;
      // The smaller change wins, so what follows stays as near to the recording as it can: an odd
      // bar shorter than half a bar is cut (3/8 in 4/4), a longer one filled up (3/4 in 4/4).
      // A cut takes silence of both voices nearest to the odd bars (from the bar before them to
      // the bar after), else the tail of a long held note (no note starts inside it; the note
      // keeps at least a beat and half of its length): there the singer took a shorter pause than
      // the meter has. Filling adds rests before the nearest note start, or holds a note longer.
      const near = (x, y) => Math.abs(x[1] - from) - Math.abs(y[1] - from);
      const fit = (spans) => spans.map(([a, z]) => [Math.max(a, lo), Math.min(z, hi)]).filter(([a, z]) => z - a >= r).sort(near)[0];
      const cut = r <= m - r ? fit(silent) || fit(held) : null;
      const inside = (spans) => spans.filter(([a, z]) => z >= lo && a <= hi).sort(near)[0];
      const pad = inside(silent) || inside(held) || [...silent, [total, total]].sort(near)[0];
      edits.push(cut ? { at: cut[1] - r, by: -r } : { at: pad[1], by: m - r });
    }
    const metered = model.bars.some((bar) => bar.meter);
    if (!edits.length && !metered) return { model, fixed: 0, barMap: model.bars.map((_, b) => b) };
    edits.sort((x, y) => x.at - y.at);
    const f = (u) => {
      let out = u;
      for (const { at: a, by } of edits) {
        if (by < 0) { if (u >= a - by) out += by; else if (u > a) out -= u - a; }
        else if (u >= a) out += by;
      }
      return out;
    };
    const length = f(total), count = Math.max(1, Math.ceil(length / m));
    const bars = Array.from({ length: count }, () => ({ vocal: "Z", ins: "Z", labels: [], meter: null, key: null, chords: [] }));
    const barMap = starts.map((u) => Math.min(count - 1, Math.floor(f(u) / m)));
    model.bars.forEach((bar, b) => {
      const into = bars[barMap[b]];
      into.labels.push(...bar.labels);
      if (bar.key) into.key = bar.key;
    });
    let out = { header: model.header, bars };
    for (const voice of VOICES) out = writeLine(out, voice, lines[voice].map((n) => ({ ...n, u0: f(n.u0), dur: f(n.u0 + n.dur) - f(n.u0) })));
    out = placeChords(out, chordLine(model).map((c) => ({ ...c, u: f(c.u) })));
    return { model: out, fixed, barMap };
  }

  // Notes on the beat grid (eighths; sixteenths where eighths would run notes together). A phrase
  // (notes with less than a quarter of silence between them) that sits a little off the grid moves
  // as a whole to where its long notes fall on the strongest beats; then each note goes to the
  // nearest grid line. Every note stays (in order), so the syllables stay on theirs.
  // Returns { model, moved } (notes that changed).
  function quantize(model) {
    const unit = Number((headerField(model, "L").split("/")[1]) || 8);
    const g = unit / 8, fine = Math.max(1, g / 2);
    if (!Number.isInteger(g) || g < 1) return { model, moved: 0 };
    const units = barUnits(model);
    const starts = [];
    units.reduce((u, n) => { starts.push(u); return u + n; }, 0);
    const total = starts[starts.length - 1] + units[units.length - 1];
    const strength = (u) => {
      let b = starts.length - 1;
      while (b > 0 && starts[b] > u) b--;
      const pos = u - starts[b], n = units[b];
      if (pos % g) return 0;
      return pos === 0 ? 4 : pos % (n / 2) === 0 ? 3 : pos % (2 * g) === 0 ? 2 : 1;
    };
    const snap = (u, step) => {
      const down = Math.floor(u / step) * step, up = down + step;
      if (u - down !== up - u) return u - down < up - u ? down : up;
      return strength(up) > strength(down) ? up : down;
    };
    let out = model, moved = 0;
    for (const voice of VOICES) {
      const notes = voiceLine(out, voice).notes;
      if (!notes.length) continue;
      const phrases = [];
      notes.forEach((n, i) => {
        if (!i || n.u0 - (notes[i - 1].u0 + notes[i - 1].dur) >= 2 * g) phrases.push([]);
        phrases[phrases.length - 1].push(i);
      });
      const on = new Array(notes.length);
      for (const phrase of phrases) {
        let best = 0, bestScore = -Infinity;
        for (let s = -Math.floor(g / 2); s <= Math.floor(g / 2); s++) {
          if (notes[phrase[0]].u0 + s < 0) continue;
          const score = phrase.reduce((sum, i) => sum + strength(notes[i].u0 + s) * notes[i].dur, 0) - Math.abs(s) * 0.01;
          if (score > bestScore) { best = s; bestScore = score; }
        }
        for (const i of phrase) on[i] = notes[i].u0 + best;
      }
      // Each note to an eighth line next to it (sixteenths only where eighths would run notes
      // together), in order: the nearest, then the stronger beat, then the longer note's beat.
      const options = on.map((u, i) => {
        const pick = (step, extra) => [...new Set([Math.floor(u / step) * step, Math.ceil(u / step) * step])]
          .map((c) => ({ c, cost: Math.abs(c - u) + extra - 0.01 * strength(c) * Math.min(notes[i].dur, 4 * g) }));
        return [...pick(g, 0), ...pick(fine, g).filter((o) => o.c % g)].filter((o) => o.c >= 0);
      });
      let prev = options[0].map((o) => ({ cost: o.cost, path: [o.c] }));
      for (let i = 1; i < options.length; i++) {
        prev = options[i].map((o) => {
          const from = prev.filter((p) => p.path[p.path.length - 1] < o.c).sort((x, y) => x.cost - y.cost)[0];
          return from ? { cost: from.cost + o.cost, path: [...from.path, o.c] } : null;
        }).filter(Boolean);
        if (!prev.length) { prev = null; break; }
      }
      if (!prev) continue;   // too dense to put on a grid; left as it is
      prev.sort((x, y) => x.cost - y.cost)[0].path.forEach((c, i) => { on[i] = c; });
      const next = notes.map((n, i) => {
        const after = i + 1 < notes.length ? on[i + 1] : total;
        const legato = i + 1 < notes.length && notes[i + 1].u0 === n.u0 + n.dur;
        const shift = on[i] - n.u0;
        let end = legato ? after : snap(n.u0 + n.dur + shift, g);
        end = Math.min(Math.max(end, on[i] + fine), after, total);
        if (end <= on[i]) end = on[i] + 1;
        return { u0: on[i], dur: end - on[i], midi: n.midi };
      });
      moved += next.filter((n, i) => n.u0 !== notes[i].u0 || n.dur !== notes[i].dur).length;
      out = writeLine(out, voice, next);
    }
    return { model: out, moved };
  }

  // How much of the vocal melody starts off the eighth-note grid, and whether the meter changes:
  // what makes YuE2 hear a lagging, stumbling melody. { offGrid, notes, meterChanges }.
  function gridCheck(model) {
    const unit = Number((headerField(model, "L").split("/")[1]) || 8);
    const g = unit / 8;
    const m = unitsPerBar(headerField(model, "M") || "4/4", unit);
    const units = barUnits(model);
    let notes = [];
    try { notes = voiceLine(model, "vocal").notes; } catch (error) { notes = []; }
    let u = 0;
    const starts = units.map((n) => { const s = u; u += n; return s; });
    const off = Number.isInteger(g) && g >= 1 ? notes.filter((n) => {
      let b = starts.length - 1;
      while (b > 0 && starts[b] > n.u0) b--;
      return (n.u0 - starts[b]) % g !== 0;
    }).length : 0;
    return { offGrid: off, notes: notes.length, meterChanges: units.filter((n) => n !== m).length };
  }

  // The vocal melody handed to the instrument voice, for an instrumental version: the Ins voice
  // gets every vocal note and keeps its own notes only where the vocal is silent (cut around the
  // vocal's notes); the Vocal voice rests. Chords stay where they are. { model, moved, cut }.
  function melodyToIns(model) {
    const vocal = voiceLine(model, "vocal").notes, ins = voiceLine(model, "ins").notes;
    let cut = 0;
    const kept = ins.flatMap((n) => {
      let parts = [{ ...n }];
      for (const v of vocal) {
        const a = v.u0, b = v.u0 + v.dur;
        parts = parts.flatMap((p) => {
          const s = p.u0, e = p.u0 + p.dur;
          if (e <= a || s >= b) return [p];
          const out = [];
          if (s < a) out.push({ ...p, dur: a - s });
          if (e > b) out.push({ ...p, u0: b, dur: e - b });
          return out;
        });
      }
      if (parts.length !== 1 || parts[0].dur !== n.dur) cut++;
      return parts;
    });
    let out = writeLine(model, "ins", [...vocal, ...kept]);
    out = writeLine(out, "vocal", []);
    return { model: out, moved: vocal.length, cut };
  }

  // Both: one meter, then the grid. { model, fixed, barMap, moved }.
  function tidy(model) {
    const even = evenMeter(model);
    const q = quantize(even.model);
    return { model: q.model, fixed: even.fixed, barMap: even.barMap, moved: q.moved };
  }

  // MIDI pitch as a name for the status line: "F#4", "Bb3".
  function pitchName(note) {
    return note.rest ? "sus" : note.letter + ({ 2: "𝄪", 1: "♯", 0: "", "-1": "♭", "-2": "𝄫" })[note.alter] + note.octave;
  }

  return { parse, serialize, sections, sectionOf, setSection, swapVoices, tieSafeRange,
    voiceNotes, editNote, moveNote, voiceLine, writeLine, chordLine, placeChords, hasChords, withoutChords, keyInfo, tidy, melodyToIns, evenMeter, quantize, gridCheck, shiftFrom, resizeNote, insertBefore, removeNotes, removeSpan, clipNotes, pasteNotes, moveNotes, writeBar, pitchName, unitDenominator,
    nudgeNote, lengthStep, stretchNote, joinNotes, splitNote, addAfter };
})();

if (typeof module !== "undefined") module.exports = ScoreModel;
