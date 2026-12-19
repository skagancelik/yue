"use strict";
// What the studio sends YuE2 for an arrangement made from a prepared score: the score, the lyrics
// and one style text. YuE2 has no way to be told "this syllable on this note" or "strings from bar
// 17", so the timeline's work is turned into what it does read (see the YuE2 repo's ABC and
// editing guides):
//
// - Vocal notes no syllable sits on would be hummed, so bars that only have such notes (and no
//   instrument notes) go to the Ins voice: the instrument plays that melody instead.
// - The sections come from the timeline: the score's section names ("% verse"), their edges moved
//   to where the singing starts and stops, and the lyrics regrouped under the same tags ([Verse])
//   by which section each syllable is sung in; the tags written in the lyrics are not used. YuE2
//   matches the two by name and order.
// - The tracks (an instrument, how it plays, in which bars) become phrases of the style text, with
//   the score's tempo: "energetic strings in the choruses, soft piano throughout, 92 BPM".
//
// The syllables keep their notes: the returned `at` is the layout saved on the arrangement.

const Arrange = (() => {
  // [English for YuE2, Turkish label]
  const INSTRUMENTS = [
    ["strings", "Yaylılar (strings)"], ["violin", "Keman"], ["cello", "Çello"], ["piano", "Piyano"],
    ["electric piano", "Elektrikli piyano"], ["acoustic guitar", "Akustik gitar"], ["electric guitar", "Elektro gitar"],
    ["bass guitar", "Bas gitar"], ["synth bass", "Synth bas"], ["808 bass", "808 bas"], ["drums", "Davul"],
    ["percussion", "Perküsyon"], ["darbuka", "Darbuka"], ["synth pad", "Synth pad"], ["synth lead", "Synth lead"],
    ["brass section", "Nefesliler (brass)"], ["trumpet", "Trompet"], ["saxophone", "Saksafon"], ["flute", "Flüt"],
    ["clarinet", "Klarnet"], ["ney", "Ney"], ["baglama", "Bağlama (saz)"], ["oud", "Ud"], ["kanun", "Kanun"],
    ["accordion", "Akordeon"], ["organ", "Org"], ["harp", "Arp"], ["choir", "Koro"],
  ];
  const FEELS = [
    ["energetic", "coşkulu"], ["uplifting", "umut veren"], ["soft", "yumuşak"], ["gentle", "nazik"],
    ["emotional", "duygusal"], ["melancholic", "hüzünlü"], ["epic", "görkemli"], ["dramatic", "dramatik"],
    ["calm", "sakin"], ["warm", "sıcak"], ["bright", "parlak"], ["dark", "karanlık"], ["rhythmic", "ritmik"],
    ["driving", "sürükleyici"], ["groovy", "groove'lu"], ["staccato", "kesik kesik"], ["legato", "bağlı, akıcı"],
    ["pizzicato", "pizzicato"], ["arpeggiated", "arpejli"], ["sustained", "uzun tutulan"], ["swelling", "giderek yükselen"],
    ["sparse", "seyrek"], ["lush", "dolgun"], ["distorted", "distorsiyonlu"], ["background", "arka planda"],
    ["prominent", "önde"],
  ];
  const feelLabel = Object.fromEntries(FEELS);
  const instrumentLabel = Object.fromEntries(INSTRUMENTS);

  // Lyric tag → the score's section name. Turkish tags lose their non-ASCII letters in sectionName.
  const CANON = { prechorus: "pre-chorus", postchorus: "post-chorus", nakarat: "chorus", refrain: "chorus", kta: "verse",
    kpr: "bridge", gir: "intro", bit: "outro", ara: "interlude", aramzik: "interlude", final: "outro" };
  const canon = (tag) => { const name = LyricsLayout.sectionName(tag || ""); return CANON[name] || name; };
  const TAG = { "pre-chorus": "Pre-Chorus", "post-chorus": "Post-Chorus" };
  const tagText = (name) => TAG[name] || name.charAt(0).toUpperCase() + name.slice(1);
  const PLURAL = { chorus: "choruses", verse: "verses", bridge: "bridges", "pre-chorus": "pre-choruses", interlude: "interludes", solo: "solos" };

  // ---- tracks → style

  // "in the choruses", "in the last chorus", "in bars 9–16"; "" for (nearly) the whole song.
  function scopeText(ranges, runs, barCount) {
    if (!ranges || !ranges.length) return "";
    const on = new Set();
    for (const [a, b] of ranges) for (let i = a; i <= b && i < barCount; i++) on.add(i);
    if (on.size >= barCount * 0.9) return "";
    const named = runs.map((run) => ({ ...run, name: canon(run.label) || "part" }));
    const taken = named.filter((run) => {
      let n = 0;
      for (let i = run.from; i <= run.to; i++) if (on.has(i)) n++;
      return n / (run.to - run.from + 1) >= 0.6;
    });
    if (!taken.length) {
      const parts = ranges.map(([a, b]) => (a === b ? `bar ${a + 1}` : `bars ${a + 1}-${b + 1}`));
      return `in ${parts.join(" and ")}`;
    }
    const groups = [];
    for (const run of taken) {
      let group = groups.find((g) => g.name === run.name);
      if (!group) groups.push(group = { name: run.name, runs: [] });
      group.runs.push(run);
    }
    const parts = groups.map(({ name, runs: picked }) => {
      const all = named.filter((run) => run.name === name);
      if (picked.length === all.length) return all.length > 1 ? `the ${PLURAL[name] || name + "s"}` : `the ${name}`;
      if (picked.length === 1 && all.length > 1) {
        const k = all.indexOf(picked[0]);
        return `the ${k === 0 ? "first" : k === all.length - 1 ? "last" : ["second", "third", "fourth"][k - 1] || `${k + 1}th`} ${name}`;
      }
      return `${picked.length} of the ${PLURAL[name] || name + "s"}`;
    });
    const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
    return `in ${list}`;
  }

  // bars null = the whole song; [] = nowhere yet (the track is left out).
  const placedNowhere = (track) => Array.isArray(track.bars) && !track.bars.length;

  function trackPhrase(track, runs, barCount) {
    if (placedNowhere(track)) return "";
    const words = [...(track.feel || []), track.instrument].filter(Boolean).join(" ");
    const scope = scopeText(track.bars, runs, barCount);
    return [words + (track.lead ? " playing the main melody" : ""), track.text, scope].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  }

  function composeStyle(base, tracks, model, { bpm = true } = {}) {
    const runs = ScoreModel.sections(model);
    const phrases = (tracks || []).filter((t) => t.instrument && !placedNowhere(t)).map((t) => trackPhrase(t, runs, model.bars.length));
    const parts = [(base || "").trim().replace(/[\s,;.]+$/, ""), ...phrases].filter(Boolean);
    const tempo = (model.header.find((l) => l.startsWith("Q:")) || "").match(/(\d+(?:\.\d+)?)\s*$/);
    if (bpm && tempo && !/\bbpm\b/i.test(base || "")) parts.push(`${Math.round(Number(tempo[1]))} BPM`);
    return parts.join(", ");
  }

  // ---- language → style

  // YuE2 expects the language in the style ("genre, instruments, vocal character, language and
  // tempo"). Turkish lyrics are told apart by their letters; section tags do not count.
  const LANGUAGES = /(?<!\p{L})(turkish|türkçe|turkce|english|ingilizce|İngilizce|spanish|ispanyolca|french|fransızca|german|almanca|italian|italyanca|portuguese|russian|rusça|arabic|arapça|persian|farsça|greek|yunanca|kurdish|kürtçe|azerbaijani|azerice|japanese|japonca|korean|korece|chinese|çince|mandarin|cantonese|hindi)(?!\p{L})/iu;
  const TURKISH_LETTERS = /[çğıöşüÇĞİÖŞÜ]/;
  const TURKISH = "Turkish";
  const namesLanguage = (style) => LANGUAGES.test(style || "");
  function lyricsLanguage(lyrics) {
    const words = (lyrics || "").replace(/\[[^\]]*\]/g, " ");
    return TURKISH_LETTERS.test(words) ? TURKISH : null;
  }

  // ---- score + lyrics

  // Notes the lyrics sing: every note with a syllable, the empty notes between two syllables of one
  // phrase (a syllable held over them), and the notes that go on without a breath after a
  // syllable until the next one (a melisma, often the long last note of a line). melisma: per
  // syllable, how many of the notes after its own it is sung over, set in the timeline (null =
  // decided as above); never past the next syllable's note.
  function sungNotes(map, sylls, tl, melisma = null) {
    const sung = new Set();
    const phraseOf = new Map();
    Align.phrases(tl).forEach((p, k) => p.notes.forEach((n) => phraseOf.set(n, k)));
    const placed = map.map((n, g) => ({ n, g })).filter((x) => x.n != null);
    // After a phrase's last syllable the phrase may go on as a hum: only a short melisma (up to
    // three notes inside one bar) still belongs to the syllable.
    const barUnits = tl.bars.length ? tl.bars[0].u1 - tl.bars[0].u0 : Infinity;
    placed.forEach(({ n, g }, i) => {
      sung.add(n);
      const next = placed[i + 1];
      const end = next ? next.n : tl.vocal.length;
      const set = melisma && Number.isInteger(melisma[g]) ? melisma[g] : null;
      if (set != null) {
        for (let x = n + 1; x < end && x <= n + set; x++) sung.add(x);
        return;
      }
      const same = next && phraseOf.get(next.n) === phraseOf.get(n);
      for (let x = n + 1, tail = 0; x < end; x++) {
        if (!same && (phraseOf.get(x) !== phraseOf.get(n) || ++tail > 3 || tl.vocal[x].u0 - tl.vocal[n].u0 >= barUnits)) break;
        sung.add(x);
      }
    });
    return sung;
  }

  // Bar of every L: unit range [u0, u1).
  const barsOf = (tl, u0, u1) => tl.bars.map((bar, b) => (bar.u0 < u1 && u0 < bar.u1 ? b : -1)).filter((b) => b >= 0);

  function instrumentalize(model, tl, sung, report) {
    const count = tl.bars.length;
    const hasVocal = new Array(count).fill(false), isSung = new Array(count).fill(false), hasIns = new Array(count).fill(false);
    for (const note of tl.vocal) for (const b of barsOf(tl, note.u0, note.u1)) { hasVocal[b] = true; if (sung.has(note.number)) isSung[b] = true; }
    for (const note of tl.ins) for (const b of barsOf(tl, note.u0, note.u1)) hasIns[b] = true;
    const free = (b) => hasVocal[b] && !isSung[b] && !hasIns[b];
    let moved = 0;
    for (let b = 0; b < count; b++) {
      if (!free(b)) continue;
      let e = b;
      while (e + 1 < count && free(e + 1)) e++;
      const [a, z] = ScoreModel.tieSafeRange(model, b, e);
      const ok = a <= z && Array.from({ length: z - a + 1 }, (_, k) => a + k).every((x) => !isSung[x] && !hasIns[x]);
      if (ok) {
        const notes = tl.vocal.filter((n) => tl.bars[a].u0 <= n.u0 && n.u0 < tl.bars[z].u1).length;
        model = ScoreModel.swapVoices(model, a, z).model;
        moved += notes;
        report.push({ kind: "ok", text: `Ölçü ${a + 1}${z > a ? `–${z + 1}` : ""}: hecesi olmayan ${notes} vokal notası enstrümana verildi (YuE2 mırıldanmasın diye).` });
      }
      b = e;
    }
    // What is left: vocal notes without syllables that share a bar with sung ones or with the instrument.
    const after = Timeline.fromModel(model);
    return { model, moved, after };
  }

  // What whole bars cannot take (a bar that also has sung notes, or a hum tied over a barline): the
  // vocal notes without a syllable go to the instrument note by note, wherever the instrument is
  // silent while they sound (it may play elsewhere in the bar). A hum sung where the instrument
  // plays stays for oneNotePerSyllable to silence.
  function handOff(model, tl, sung, report) {
    let voc, ins;
    try { voc = ScoreModel.voiceLine(model, "vocal").notes; ins = ScoreModel.voiceLine(model, "ins").notes; } catch (error) { return { model, moved: 0 }; }
    if (voc.length !== tl.vocal.length) return { model, moved: 0 };
    const free = (u0, u1) => !ins.some((n) => n.u0 < u1 && u0 < n.u0 + n.dur);
    const keep = [], moved = [];
    voc.forEach((note, i) => {
      if (!sung.has(i) && free(note.u0, note.u0 + note.dur)) moved.push(note); else keep.push(note);
    });
    if (!moved.length) return { model, moved: 0 };
    model = ScoreModel.writeLine(ScoreModel.writeLine(model, "vocal", keep), "ins", [...ins, ...moved]);
    const where = [...new Set(moved.map((n) => tl.vocal[voc.indexOf(n)].bar + 1))];
    report.push({ kind: "ok", text: `Ölçü ${where.slice(0, 8).join(", ")}${where.length > 8 ? "…" : ""}: söylenen notaların yanındaki hecesiz ${moved.length} nota enstrümana verildi.` });
    return { model, moved: moved.length };
  }

  // ---- one syllable, one note
  // YuE2 decides on its own which note each syllable is sung on; it reads the score note by note
  // and the lyrics syllable by syllable, so it follows the layout best when the two counts agree.
  // What the timeline says in other ways is written into the notes:
  // - vocal notes no syllable is sung on (a hum the instrument could not take) become rests, or
  //   YuE2 puts the next words on them and every word after comes late;
  // - two syllables on one note: the note is split, one note each (same pitch, on the grid);
  // - a melisma note at the same pitch as the note before, or shorter than a sixteenth (a
  //   transcription ornament), joins that note: the syllable is held, not sung again.
  // Melismas over different pitches stay: the line breaks (one line per sung phrase) keep them
  // inside their line. Returns { model, tl, at, melisma, silenced, split, joined }.
  function oneNotePerSyllable(model, tl, map, sylls, melisma) {
    const sung = sungNotes(map, sylls, tl, melisma);
    const line = ScoreModel.voiceLine(model, "vocal").notes;
    if (line.length !== tl.vocal.length || line.some((n, i) => n.u0 !== tl.vocal[i].u0)) return null;
    const sixteenth = Math.max(1, tl.unit / 16);
    const on = tl.vocal.map(() => []);
    map.forEach((n, g) => { if (n != null && on[n]) on[n].push(g); });
    const at = map.map(() => null);
    const notes = [];
    let silenced = 0, split = 0, joined = 0;
    let owner = null;   // the syllable a note without one carries on
    line.forEach((note, i) => {
      const gs = on[i];
      if (!gs.length && !sung.has(i)) { silenced++; owner = null; return; }
      if (gs.length > 1 && note.dur >= gs.length) {
        const grid = note.dur >= gs.length * sixteenth ? sixteenth : 1;
        const piece = Math.max(grid, Math.floor(note.dur / gs.length / grid) * grid);
        gs.forEach((g, k) => {
          const u0 = note.u0 + piece * k;
          const dur = k === gs.length - 1 ? note.dur - piece * k : piece;
          notes.push({ u0, dur, midi: note.midi, g });
          at[g] = u0;
        });
        split++;
        owner = gs[gs.length - 1];
        return;
      }
      if (gs.length) {
        notes.push({ u0: note.u0, dur: note.dur, midi: note.midi, g: gs[0] });
        for (const g of gs) at[g] = note.u0;
        owner = gs[gs.length - 1];
        return;
      }
      const prev = notes[notes.length - 1];
      if (owner != null && prev && prev.u0 + prev.dur === note.u0 && (prev.midi === note.midi || note.dur < sixteenth)) {
        prev.dur += note.dur;
        joined++;
        return;
      }
      notes.push({ u0: note.u0, dur: note.dur, midi: note.midi, g: null });
    });
    if (!silenced && !split && !joined) return { model, tl, at, melisma, silenced, split, joined };
    const out = ScoreModel.writeLine(model, "vocal", notes.map(({ u0, dur, midi }) => ({ u0, dur, midi })));
    // A melisma is now the notes after a syllable's own until the next syllable's.
    const counts = map.map(() => null);
    let last = null;
    for (const n of notes) {
      if (n.g != null) { last = n.g; counts[last] = 0; } else if (last != null) counts[last]++;
    }
    return { model: out, tl: Timeline.fromModel(out), at, melisma: counts, silenced, split, joined };
  }

  // The names of the unsung sections that have a melody (Ins notes): "intro", "interludes" …
  function playedParts(model) {
    const ins = ScoreModel.voiceNotes(model, "ins");
    const names = [];
    for (const run of ScoreModel.sections(model)) {
      if (run.sung || !run.label) continue;
      let notes = false;
      for (let b = run.from; b <= run.to; b++) if (ins[b] && ins[b].notes.some((n) => !n.rest)) notes = true;
      if (notes) names.push(canon(run.label));
    }
    const counts = new Map();
    for (const n of names) counts.set(n, (counts.get(n) || 0) + 1);
    return [...counts].map(([n, c]) => (c > 1 ? PLURAL[n] || `${n}s` : n));
  }

  // ---- sections: all from the timeline
  // What YuE2 is told is intro, verse, chorus … comes from the timeline alone: the score's bar
  // labels (the Bölüm lane) and the syllables on notes; the tags written in the lyrics are not
  // used. Edges between a sung and an unsung section follow the singing: a pickup sung in the last
  // bar of an unsung section starts the sung one there, unsung bars at the end of a sung section
  // go to the unsung one after it (at its start, to the one before). Unsung bars before the first
  // and after the last sung section are intro and outro, two or more between two sung ones an
  // interlude.

  // Bars something is sung in: where a sung note starts, and the bars it holds over for at least half.
  function sungBars(tl, sung) {
    const bars = new Set();
    for (const n of sung) {
      const note = tl.vocal[n];
      if (!note) continue;
      for (const b of barsOf(tl, note.u0, note.u1)) {
        const bar = tl.bars[b];
        if (b === note.bar || (Math.min(note.u1, bar.u1) - Math.max(note.u0, bar.u0)) * 2 >= bar.u1 - bar.u0) bars.add(b);
      }
    }
    return bars;
  }

  // Section names that mean the instruments play there.
  const PLAYED = new Set(["intro", "outro", "interlude", "solo", "instrumental", "break", "breakdown", "bridge", "drop"]);

  // [{ label, from, to, sung }]: the sections the arrangement sends; sung = something is sung there.
  function songSections(tl, model, sung) {
    const on = sungBars(tl, sung);
    const anySung = (a, z) => { for (let b = a; b <= z; b++) if (on.has(b)) return true; return false; };
    const runs = ScoreModel.sections(model).map((run) => ({ label: canon(run.label), from: run.from, to: run.to }));
    // A pickup: an unsung section's only sung bar is its last, before a sung section.
    for (let k = 0; k + 1 < runs.length; k++) {
      const a = runs[k], b = runs[k + 1];
      if (on.has(a.to) && !anySung(a.from, a.to - 1) && anySung(b.from, b.to)) { b.from = a.to; a.to--; }
    }
    for (let k = 0; k + 1 < runs.length; k++) {
      const a = runs[k], b = runs[k + 1];
      if (a.from > a.to) continue;
      const aSung = anySung(a.from, a.to), bSung = anySung(b.from, b.to);
      if (aSung && !bSung) while (a.to > a.from && !on.has(a.to)) { a.to--; b.from--; }
      if (!aSung && bSung) while (b.from < b.to && !on.has(b.from)) { b.from++; a.to++; }
    }
    const out = runs.filter((run) => run.from <= run.to).map((run) => ({ ...run, sung: anySung(run.from, run.to) }));
    // Two bars or more played between two sung sections are an interlude.
    for (let k = 0; k + 1 < out.length; k++) {
      const a = out[k], b = out[k + 1];
      if (!a.sung || !b.sung) continue;
      let z = a.to, f = b.from;
      while (!on.has(z)) z--;
      while (!on.has(f)) f++;
      if (f - z - 1 < 2) continue;
      out.splice(k + 1, 0, { label: "interlude", from: z + 1, to: f - 1, sung: false });
      a.to = z;
      b.from = f;
      k++;
    }
    const firstSung = out.findIndex((run) => run.sung);
    if (firstSung >= 0) {
      const first = out[firstSung];
      let f = first.from;
      while (!on.has(f)) f++;
      if (f > first.from) { out.splice(firstSung, 0, { label: "intro", from: first.from, to: f - 1, sung: false }); first.from = f; }
      const lastSung = out.length - 1 - [...out].reverse().findIndex((run) => run.sung);
      const last = out[lastSung];
      let z = last.to;
      while (!on.has(z)) z--;
      if (z < last.to) { out.splice(lastSung + 1, 0, { label: "outro", from: z + 1, to: last.to, sung: false }); last.to = z; }
    }
    // Sung bars without a name are a verse. Bars nothing is sung in keep an instrumental name
    // (solo, bridge …); any other (a chorus left without its words) is named by where it is.
    const first = out.findIndex((run) => run.sung), last = out.length - 1 - [...out].reverse().findIndex((run) => run.sung);
    out.forEach((run, k) => {
      if (run.sung) run.label = run.label || "verse";
      else if (!PLAYED.has(run.label)) run.label = first < 0 || k < first ? "intro" : k > last ? "outro" : "interlude";
    });
    // Unsung neighbours with one name are one section.
    return out.reduce((all, run) => {
      const prev = all[all.length - 1];
      if (prev && !prev.sung && !run.sung && prev.label === run.label) prev.to = run.to; else all.push(run);
      return all;
    }, []);
  }

  // The section (an index into sections) every syllable is sung in; one on no note goes with the
  // syllable before it (or, at the start, the one after).
  function syllableSections(sylls, map, tl, sections) {
    const ofBar = [];
    sections.forEach((run, k) => { for (let b = run.from; b <= run.to; b++) ofBar[b] = k; });
    const of = map.map((n) => (n != null && tl.vocal[n] ? ofBar[tl.vocal[n].bar] : null));
    for (let g = 1; g < of.length; g++) if (of[g] == null) of[g] = of[g - 1];
    for (let g = of.length - 2; g >= 0; g--) if (of[g] == null) of[g] = of[g + 1];
    return of.map((k) => k ?? 0);
  }

  const withSections = (model, sections) => {
    const starts = new Map(sections.map((run) => [run.from, run.label]));
    return { ...model, bars: model.bars.map((bar, b) => ({ ...bar, labels: starts.has(b) ? [starts.get(b)] : [] })) };
  };

  // The lyrics YuE2 reads: the syllables of every sung section under its tag, in the score's
  // order, with the words and punctuation as written. A line is a line as written: the singer wrote
  // them as sung. A written line sung in two phrases (a breath between words, a rest of an eighth or
  // more) is cut there too, when both halves keep at least MIN_LINE syllables: YuE2 learned lyric
  // lines that start where the singer starts again. Shorter pieces ("hiç", "ki") stay on their line;
  // a recording's every short breath would otherwise shred the words. phraseOf: the phrase of every
  // syllable (null = as written).
  const MIN_LINE = 4;
  function songLyrics(lyrics, sylls, of, sections, phraseOf = null) {
    const parts = sections.map(() => null);
    const written = sylls.map((syl, g) => g === 0 || of[g] !== of[g - 1] || lyrics.slice(sylls[g - 1].to, syl.from).includes("\n"));
    const cut = new Array(sylls.length).fill(false);
    if (phraseOf) {
      for (let a = 0; a < sylls.length;) {
        let b = a + 1;
        while (b < sylls.length && !written[b]) b++;
        let from = a;
        for (let g = a + 1; g < b; g++) {
          if (phraseOf[g] !== phraseOf[g - 1] && !sylls[g - 1].joined && g - from >= MIN_LINE && b - g >= MIN_LINE) { cut[g] = true; from = g; }
        }
        a = b;
      }
    }
    sylls.forEach((syl, g) => {
      const k = of[g];
      if (parts[k] == null) { parts[k] = syl.text; return; }
      const gap = lyrics.slice(sylls[g - 1].to, syl.from);
      const breath = written[g] || cut[g];
      // "be-ni" written to place syllables is the word "beni".
      const text = gap === "-" ? "" : gap.replace(/\[[^\]\n]*\]/g, " ").replace(/[-_*~|%\\]/g, " ").replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ");
      parts[k] += (breath ? text.trim() + "\n" : text) + syl.text;
    });
    // A part nothing is sung in goes as its tag alone ([Intro], [Interlude] …), in its place: the
    // lyrics then have the same sections in the same order as the score, and YuE2 is told there are
    // no words there (otherwise it may sing the melody it finds there, humming).
    return sections.map((run, k) => (parts[k] != null ? `[${tagText(run.label)}]\n${parts[k].split("\n").map((l) => l.trim()).join("\n").trim()}`
      : run.sung ? null : `[${tagText(run.label)}]`)).filter(Boolean).join("\n\n");
  }

  // The phrase every syllable is sung in (one on no note: the one before it).
  function syllablePhrases(tl, map) {
    const of = new Map();
    Align.phrases(tl).forEach((p, k) => p.notes.forEach((n) => of.set(n, k)));
    let last = null;
    return map.map((n) => (last = n != null && of.has(n) ? of.get(n) : last));
  }

  // How the sent lines fit their notes: { lines, even (as many sung notes as syllables), worst }.
  function lineFit(tl, map, sylls, phraseOf, sung) {
    const rows = new Map();
    map.forEach((n, g) => {
      const k = phraseOf[g];
      if (k == null) return;
      if (!rows.has(k)) rows.set(k, { syllables: 0, words: [] });
      const row = rows.get(k);
      row.syllables++;
      row.words.push(sylls[g].text + (sylls[g].joined ? "" : " "));
    });
    const ps = Align.phrases(tl);
    let even = 0, worst = null, most = 0;
    for (const [k, row] of rows) {
      const notes = ps[k] ? ps[k].notes.filter((n) => sung.has(n)).length : 0;
      if (notes <= row.syllables) even++;
      else if (notes - row.syllables > most) { most = notes - row.syllables; worst = row.words.join("").trim().split(" ").slice(0, 4).join(" "); }
    }
    return { lines: rows.size, even, worst, most };
  }

  // The sections compile will send, for the timeline to show: { sections: [{ label, from, to,
  // sung, t0, t1 }], of: the section of every syllable }; null without syllables.
  function plannedSections(tl, model, lyrics, map, melisma = null) {
    const sylls = LyricsLayout.allSyllables(lyrics);
    if (!sylls.length || !Array.isArray(map) || map.length !== sylls.length) return null;
    if (!Array.isArray(melisma) || melisma.length !== sylls.length) melisma = null;
    const sections = songSections(tl, model, sungNotes(map, sylls, tl, melisma))
      .map((run) => ({ ...run, t0: tl.bars[run.from].t0, t1: tl.bars[run.to].t1 }));
    return { sections, of: syllableSections(sylls, map, tl, sections) };
  }

  // abc: the score; lyrics: the lyrics (with corrected letters); map: the note of every syllable on
  // that score (null = none; another length means "lay them out automatically"); tracks; style: the
  // style as written; chords: false to leave the score's chords out (the accompaniment is then
  // YuE2's own). Returns { abc, lyrics, style, cot, chords, at, map, report, structure, language }:
  // cot is "full" when chords go with the score (YuE2 plays to them), else "melody"; language is the
  // language put at the head of the style (options.language, on by default: Turkish lyrics and a
  // style naming no language), else null.
  function compile({ abc, lyrics, map, melisma = null, tracks = [], style = "", chords = true, options = {} }) {
    const opts = { instrumentalize: true, fit: true, phraseLines: true, sections: true, bpm: true, language: true, instrumentalParts: true, ...options };
    const report = [];
    let model = ScoreModel.parse(abc);
    const had = ScoreModel.chordLine(model).length;
    if (had && !chords) {
      model = ScoreModel.withoutChords(model);
      report.push({ kind: "ok", text: `Notadaki ${had} akor gönderilmiyor: eşliği (armoniyi) YuE2 kendisi uyduracak (mod: melody).` });
    } else if (had) {
      report.push({ kind: "ok", text: `Notadaki ${had} akor gidiyor: YuE2 eşliği şarkının bu akorlarına göre çalacak (mod: full).` });
    }
    const cot = had && chords ? "full" : "melody";
    const tempo = styleTempo(model, style);
    if (tempo) {
      model = tempo.model;
      report.push({ kind: "ok", text: tempo.text });
    }
    const grid = ScoreModel.gridCheck(model);
    if (grid.notes && grid.offGrid / grid.notes > 0.2) {
      report.push({ kind: "warn", text: `Vokal notalarının ${grid.offGrid}/${grid.notes} tanesi vuruş dışında başlıyor; YuE2 melodiyi kaymış, aksak duyar. Zaman çizgisinde "Notaları hizala" ile düzelt.` });
    }
    if (grid.meterChanges) {
      report.push({ kind: "warn", text: `Notada ${grid.meterChanges} ölçü şarkının ölçüsünden farklı (ör. 4/4 içinde 2/4); ritim orada takılır. "Notaları hizala" bunu da düzeltir.` });
    }
    let tl = Timeline.fromModel(model);
    const sylls = LyricsLayout.allSyllables(lyrics);
    if (!Array.isArray(map) || map.length !== sylls.length) {
      map = Align.autoAlign(tl, lyrics);
      melisma = null;
      if (sylls.length) report.push({ kind: "warn", text: "Bu söz için kayıtlı hece yerleşimi yok; heceler otomatik yerleştirildi. Zaman çizgisinde kontrol etmek daha iyi sonuç verir." });
    }
    // A melisma counts notes after a syllable's own: the ones it is sung over stay in Vocal, in order.
    if (!Array.isArray(melisma) || melisma.length !== sylls.length) melisma = null;
    const loose = map.filter((n) => n == null).length;
    if (loose) report.push({ kind: "warn", text: `${loose} hece hiçbir notaya yerleşmemiş; YuE2 onları kendi yerleştirir.` });

    if (opts.instrumentalize && sylls.length) {
      const at = Timeline.onsets(tl, map);
      const done = instrumentalize(model, tl, sungNotes(map, sylls, tl, melisma), report);
      if (done.moved) {
        model = done.model;
        tl = done.after;
        map = Timeline.mapFromOnsets(tl, at);
      }
      const rest = handOff(model, tl, sungNotes(map, sylls, tl, melisma), report);
      if (rest.moved) {
        model = rest.model;
        tl = Timeline.fromModel(model);
        map = Timeline.mapFromOnsets(tl, at);
      }
    }
    if (opts.fit && sylls.length) {
      const fitted = oneNotePerSyllable(model, tl, map, sylls, melisma);
      if (fitted && (fitted.silenced || fitted.split || fitted.joined)) {
        model = fitted.model;
        tl = fitted.tl;
        map = Timeline.mapFromOnsets(tl, fitted.at);
        melisma = fitted.melisma;
        if (fitted.silenced) report.push({ kind: "ok", text: `Hecesi olmayan ${fitted.silenced} vokal notası susturuldu: YuE2 sonraki sözleri onlara kaydırmasın diye (enstrüman o anda başka bir şey çalıyordu).` });
        if (fitted.split) report.push({ kind: "ok", text: `İki hecenin paylaştığı ${fitted.split} nota ikiye bölündü: her hece kendi notasında söylensin.` });
        if (fitted.joined) report.push({ kind: "ok", text: `Hecesini uzatan ${fitted.joined} kısa ya da aynı perdeden nota bir önceki notaya bağlandı (hece yeniden söylenmesin).` });
      }
    }
    const sungNow = sungNotes(map, sylls, tl, melisma);
    const still = tl.vocal.filter((n) => !sungNow.has(n.number));
    if (sylls.length && still.length) {
      const bars = [...new Set(still.map((n) => n.bar + 1))];
      report.push({ kind: "warn", text: `${still.length} vokal notasında hece yok (ölçü ${bars.slice(0, 8).join(", ")}${bars.length > 8 ? "…" : ""}). Söylenmesin istiyorsan o ölçüleri Vokal ⇄ Enstrüman yap ya da hece koy.` });
    }

    let outLyrics = lyrics.trim();
    if (opts.sections && sylls.length) {
      const sections = songSections(tl, model, sungNotes(map, sylls, tl, melisma));
      model = withSections(model, sections);
      const phraseOf = opts.phraseLines ? syllablePhrases(tl, map) : null;
      outLyrics = songLyrics(lyrics, sylls, syllableSections(sylls, map, tl, sections), sections, phraseOf);
      if (phraseOf) {
        const fit = lineFit(tl, map, sylls, phraseOf, sungNotes(map, sylls, tl, melisma));
        // A held line end is normal; three notes or more over one line's syllables leave YuE2 to guess.
        report.push({ kind: fit.most >= 3 ? "warn" : "ok", text: fit.even === fit.lines
          ? `Söz ${fit.lines} satır olarak gidiyor, her satır bir melodi cümlesi ve her hece kendi notasında.`
          : `Söz ${fit.lines} satır olarak gidiyor (her satır bir melodi cümlesi); ${fit.lines - fit.even} satırda bir hece birden çok notaya uzanıyor (melisma)${fit.most >= 3 ? `. En çok «${fit.worst}» satırında (${fit.most} nota fazla): YuE2 hangi heceyi uzatacağını orada kendisi seçer; o notalara hece koymak ya da birleştirmek daha kesin sonuç verir` : ""}.` });
      }
    }
    const out = ScoreModel.serialize(model).text;
    tl = Timeline.build(out);
    const structure = ScoreModel.sections(model).map((run) => ({ label: run.label, from: run.from, to: run.to, sung: run.sung }));
    let finalStyle = composeStyle(style, tracks, model, opts);
    // The parts the instruments play, said in the style too, when the user's words do not already:
    // with a melody but no words, YuE2 otherwise tends to give it to a voice.
    const played = sylls.length ? playedParts(model) : [];
    if (opts.instrumentalParts && played.length && !/instrumental|enstr[uü]mantal/i.test(finalStyle)) {
      const list = played.length > 1 ? `${played.slice(0, -1).join(", ")} and ${played[played.length - 1]}` : played[0];
      const phrase = `instrumental ${list} with the melody on a lead instrument`;
      const tempo = finalStyle.match(/, (\d+ BPM)$/);
      finalStyle = tempo ? `${finalStyle.slice(0, tempo.index)}, ${phrase}${tempo[0]}` : [finalStyle, phrase].filter(Boolean).join(", ");
      report.push({ kind: "ok", text: `Stile eklendi: "${phrase}" (sözü olmayan bölümlerde melodiyi insan sesi değil enstrüman çalsın diye).` });
    }
    const language = opts.language && !namesLanguage(finalStyle) ? lyricsLanguage(lyrics) : null;
    if (language) {
      finalStyle = [language, finalStyle].filter(Boolean).join(", ");
      report.push({ kind: "ok", text: `Stile dil eklendi: ${language} (YuE2 dili stilde bekliyor).` });
    }
    return { abc: out, lyrics: outLyrics, style: finalStyle, cot, chords: cot === "full" ? had : 0, at: Timeline.onsets(tl, map), map, melisma, report, structure, language };
  }

  // ---- straight from a recording, in one step
  // A recording sung by the user (with its instrumental parts hummed or played) and the lyrics
  // written with their tags ([Verse], [Chorus], [Interlude] …), made into a YuE2 request with no
  // editing: the transcription is put on the beat when it is not, the lines are laid on the sung
  // phrases (a played part named by a tag is left out between them), the score's sections are
  // named by the lyrics' tags where those words are sung, and the rest is compile's work. The
  // harmony is YuE2's own (cot=melody), like a cover from the recording.

  // The lyrics' tags as the score's section names: each tagged lyric section from the bar of its
  // first sung syllable to the bar of its last, and a played part ([Interlude], [Solo] …) on the
  // bars between the lines around it.
  function nameSections(model, tl, lyrics, map) {
    const sections = LyricsLayout.lyricSections(lyrics);
    const sylls = LyricsLayout.allSyllables(lyrics);
    const barOf = (g) => (map[g] != null && tl.vocal[map[g]] ? tl.vocal[map[g]].bar : null);
    // A syllable's phrase goes on to its last note (a held end): the bar that note is in.
    const phraseEnd = new Map();
    for (const p of Align.phrases(tl)) for (const n of p.notes) phraseEnd.set(n, tl.vocal[p.notes[p.notes.length - 1]].bar);
    const endOf = (g) => (map[g] != null && phraseEnd.has(map[g]) ? phraseEnd.get(map[g]) : barOf(g));
    const spans = sections.map((section, k) => {
      const gs = sylls.map((syl, g) => (syl.section === k && barOf(g) != null ? g : null)).filter((g) => g != null);
      return gs.length && section.tag ? { label: canon(section.tag), from: Math.min(...gs.map(barOf)), to: Math.max(...gs.map(endOf)) } : null;
    });
    let named = 0;
    for (const span of spans) if (span && span.label) { model = ScoreModel.setSection(model, span.from, span.to, span.label); named++; }
    const { lines } = Align.lyricLines(lyrics);
    lines.forEach((line, i) => {
      if (!i || !line.played.length) return;
      const prev = lines[i - 1].gs.map(endOf).filter((b) => b != null);
      const next = line.gs.map(barOf).filter((b) => b != null);
      if (!prev.length || !next.length) return;
      const from = Math.max(...prev) + 1, to = Math.min(...next) - 1;
      const label = canon(line.played[line.played.length - 1]);
      // [Instrumental], [Ara müzik] … between two sung parts is an interlude; a named solo or
      // bridge keeps its name.
      if (from <= to && label) model = ScoreModel.setSection(model, from, to, PLAYED.has(label) && label !== "instrumental" ? label : "interlude");
    });
    return { model, named };
  }

  // frames (optional): Voicing.frames of the recording, to tell its hummed stretches from its words.
  function fromRecording({ abc, lyrics, style = "", tracks = [], frames = null, model: songModel = "yue2" }) {
    const notes = [];
    let model = ScoreModel.parse(abc);
    let hummed = null;
    if (frames && typeof Voicing !== "undefined") {
      try { hummed = Voicing.hummedNotes(frames, Timeline.fromModel(model)); } catch (error) { hummed = null; }
    }
    const grid = ScoreModel.gridCheck(model);
    if (grid.notes && (grid.offGrid / grid.notes > 0.2 || grid.meterChanges)) {
      const tidied = ScoreModel.tidy(model);
      model = tidied.model;
      const after = ScoreModel.gridCheck(model);
      notes.push({ kind: "ok", text: `Melodi vuruşa hizalandı: vuruş dışında başlayan vokal notası ${grid.offGrid}/${grid.notes} → ${after.offGrid}${tidied.fixed ? `, ${tidied.fixed} farklı ölçü düzeltildi` : ""}.` });
    }
    let tl = Timeline.fromModel(model);
    // Tidying keeps every note in its order: the hummed flags go by note number.
    const count = new Set(tl.vocal.map((n) => n.number)).size;
    if (hummed && hummed.length !== count) hummed = null;
    const sylls = LyricsLayout.allSyllables(lyrics);
    const map = Align.autoAlign(tl, lyrics, { hummed });
    if (hummed && sylls.length) {
      // The hummed bars left without words: what the recording told apart.
      const worded = new Set(map.filter((n) => n != null));
      const wordedBars = new Set(tl.vocal.filter((n) => worded.has(n.number)).map((n) => n.bar));
      const bars = [...new Set(tl.vocal.filter((n) => hummed[n.number] && !wordedBars.has(n.bar)).map((n) => n.bar))].sort((a, b) => a - b);
      if (bars.length) notes.push({ kind: "ok", text: `Kayıtta sözsüz mırıldandığın ölçüler (ünsüz sesi yok): ${spans(bars)}. Oraya söz konmadı.` });
    }
    if (sylls.length) {
      const named = nameSections(model, tl, lyrics, map);
      model = named.model;
      const placed = map.filter((n) => n != null).length;
      notes.push({ kind: placed === sylls.length ? "ok" : "warn", text: `Sözün ${placed}/${sylls.length} hecesi kayıttaki melodiye otomatik yerleşti${named.named ? `; bölümler söz etiketlerine göre adlandırıldı (${named.named})` : ""}.` });
    }
    // Only section tags, no words: an instrumental of the recording. Its melody goes to the
    // instrument voice (left in Vocal it is hummed by a voice or dropped) over the song's chords.
    if (!sylls.length) {
      const compiled = instrumentalVersion(compile({ abc: ScoreModel.serialize(model).text, lyrics, map, tracks, style, chords: true, options: { fit: false, instrumentalParts: false } }));
      compiled.report = [...notes, ...compiled.report.filter((r) => !/kayıtlı hece yerleşimi yok/.test(r.text))];
      return compiled;
    }
    // ACE-Music gets the lines as written (it places words itself; a line cut at a breath only confuses it).
    const compiled = compile({ abc: ScoreModel.serialize(model).text, lyrics, map, tracks, style, chords: false, options: { phraseLines: songModel !== "ace" } });
    compiled.report = [...notes, ...compiled.report.filter((r) => !/kayıtlı hece yerleşimi yok/.test(r.text))];
    return compiled;
  }

  // The tempo written in the style ("72 BPM") is the song's: a score read from a recording often has
  // another (125 where the singer felt 72, sung freely without a click). The score's Q: is set to
  // the style's BPM, or to twice or half of it when the notes are written that way (eighths of a
  // 72 BPM ballad written as quarters at 144), so the notes keep their lengths and the song its
  // feel. Both models read the tempo from the score. Returns { model, text } or null.
  function styleTempo(model, style) {
    const asked = (style || "").match(/(\d{2,3}(?:[.,]\d+)?)\s*bpm\b/i);
    const q = model.header.findIndex((l) => /^Q:\s*1\/4\s*=\s*\d/.test(l));
    if (!asked || q < 0) return null;
    const want = Number(asked[1].replace(",", "."));
    const has = Number(model.header[q].split("=")[1]);
    if (!(want >= 30 && want <= 250) || !has) return null;
    const target = [want, want * 2, want / 2].reduce((a, b) => (Math.abs(Math.log(b / has)) < Math.abs(Math.log(a / has)) ? b : a));
    if (Math.abs(target - has) / has < 0.03) return null;
    const bpm = Math.round(target);
    const header = model.header.map((l, i) => (i === q ? `Q:1/4=${bpm}` : l));
    const how = bpm === Math.round(want) ? "" : bpm > want ? ` (nota yarım vuruşla yazılmış: ${bpm} = ${Math.round(want)} BPM hissi)` : ` (nota çift vuruşla yazılmış: ${bpm} = ${Math.round(want)} BPM hissi)`;
    return { model: { ...model, header }, text: `Notanın temposu stile göre ayarlandı: ${has} → ${bpm}${how}. Stilde yazdığın ${Math.round(want)} BPM esas.` };
  }

  // Bar indices as "3–9, 26–33" (1-based).
  function spans(bars) {
    const out = [];
    for (const b of bars) {
      const last = out[out.length - 1];
      if (last && b === last[1] + 1) last[1] = b; else out.push([b, b]);
    }
    return out.map(([a, b]) => (a === b ? `${a + 1}` : `${a + 1}–${b + 1}`)).join(", ");
  }

  // An instrumental version of a compiled request: no words are sent, the melody the lyrics would
  // be sung on is played by the instrument voice over the same chords, sections and tempo, so the
  // backing leaves its places to the melody. Lyrics keep only their section tags; the style says
  // instrumental and loses its voice descriptions. Returns the request with its report extended.
  function instrumentalVersion(compiled) {
    // Notes about syllables do not apply: no words are sent.
    // Nor does the language compile put in the style for the words (one the user wrote stays).
    const report = compiled.report.filter((r) => !/hece|^Stile dil eklendi/i.test(r.text));
    const moved = ScoreModel.melodyToIns(ScoreModel.parse(compiled.abc));
    const tags = compiled.lyrics.split("\n").map((line) => line.trim()).filter((line) => /^\[[^\]]+\]$/.test(line));
    const parts = compiled.style.split(",").map((p) => p.trim()).filter(Boolean);
    if (compiled.language && parts[0] === compiled.language) parts.shift();
    const voice = /vocal|voice|singer|sung|sing|choir|rap\b|vokal|şarkıcı/i;
    const dropped = parts.filter((p) => voice.test(p));
    const style = ["Instrumental", "no vocals", ...parts.filter((p) => !voice.test(p) && !/^instrumental$|^no vocals$/i.test(p)),
      "expressive lead instrument plays the melody"].join(", ");
    report.push({ kind: "ok", text: `Enstrümantal: ${moved.moved} vokal notası enstrüman sesine geçti; söz gitmiyor, yalnız bölüm etiketleri (${tags.length}) gidiyor.` });
    if (moved.cut) report.push({ kind: "warn", text: `${moved.cut} enstrüman notası vokal melodisiyle çakıştığı için kısaltıldı ya da kaldırıldı (enstrüman sesi tek melodi çalabilir).` });
    if (dropped.length) report.push({ kind: "ok", text: `Stilden vokal tarifi çıkarıldı: ${dropped.join(", ")}.` });
    return { ...compiled, abc: ScoreModel.serialize(moved.model).text, lyrics: tags.join("\n\n"), style, report, language: null, instrumental: true };
  }

  // The chords of another score of the same recording (a newer melody extraction) put into this
  // one by time: each where it starts in seconds, on the nearest eighth note. The notes, and so
  // the syllables on them, stay as they are; the score's own chords are replaced. Returns
  // { abc, count, dropped, tempo: [this bpm, that bpm] }.
  function borrowChords(abc, from) {
    const model = ScoreModel.parse(abc), other = ScoreModel.parse(from);
    const tl = Timeline.fromModel(model), otl = Timeline.fromModel(other);
    const total = tl.bars.length ? tl.bars[tl.bars.length - 1].u1 : 0;
    const eighth = Math.max(1, tl.unit / 8);
    const line = [];
    let dropped = 0;
    for (const chord of otl.chords) {
      const u = Math.round(chord.t0 / tl.perUnit / eighth) * eighth;
      if (u < 0 || u >= total) { dropped++; continue; }
      const same = line.findIndex((c) => c.u === u);
      if (same >= 0) line[same] = { u, name: chord.name }; else line.push({ u, name: chord.name });
    }
    const out = ScoreModel.placeChords(ScoreModel.withoutChords(model), line);
    return { abc: ScoreModel.serialize(out).text, count: line.length, dropped, tempo: [tl.bpm, otl.bpm] };
  }

  // ---- chords suggested from the melody (no recording needed)
  // The key's own triads; each segment (a bar, or half of a 4/4 bar) gets the one whose tones its
  // melody notes (Vocal and Ins, longer and on-the-beat notes counting more) fit best. A Viterbi pass
  // keeps the harmony from changing without reason, starts and ends on the tonic, and likes V → I.
  const SHARP_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const FLAT_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
  // [semitones above the tonic, minor triad, how common]
  const MAJOR_TRIADS = [[0, false, 1], [2, true, 0.55], [4, true, 0.3], [5, false, 0.9], [7, false, 0.9], [9, true, 0.7], [10, false, 0.35]];
  const MINOR_TRIADS = [[0, true, 1], [3, false, 0.65], [5, true, 0.8], [7, false, 0.7], [7, true, 0.5], [8, false, 0.7], [10, false, 0.65]];
  // Krumhansl–Kessler key profiles (how much each degree belongs to a major / minor key).
  const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const MAJOR_KEYS = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
  const MINOR_KEYS = ["Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm"];

  // The key the melody is in, from how long each pitch class sounds (the written K: wins a near tie).
  function melodyKey(notes, written) {
    const hist = new Array(12).fill(0);
    for (const n of notes) hist[n.midi % 12] += n.u1 - n.u0;
    const corr = (profile, tonic) => {
      const xs = hist, ys = xs.map((_, pc) => profile[(pc - tonic + 12) % 12]);
      const mx = xs.reduce((a, b) => a + b, 0) / 12, my = ys.reduce((a, b) => a + b, 0) / 12;
      let num = 0, dx = 0, dy = 0;
      for (let i = 0; i < 12; i++) { num += (xs[i] - mx) * (ys[i] - my); dx += (xs[i] - mx) ** 2; dy += (ys[i] - my) ** 2; }
      return dx && dy ? num / Math.sqrt(dx * dy) : 0;
    };
    let best = { ...written, score: corr(written.minor ? MINOR_PROFILE : MAJOR_PROFILE, written.tonic) + 0.02 };
    for (let tonic = 0; tonic < 12; tonic++) for (const minor of [false, true]) {
      const score = corr(minor ? MINOR_PROFILE : MAJOR_PROFILE, tonic);
      if (score > best.score) best = { tonic, minor, score };
    }
    const name = (best.minor ? MINOR_KEYS : MAJOR_KEYS)[best.tonic];
    return { ...ScoreModel.keyInfo(`K:${name}`), name };
  }

  function suggestChords(abc) {
    const model = ScoreModel.parse(abc);
    const tl = Timeline.fromModel(model);
    const notes = [...tl.vocal, ...tl.ins];
    const key = melodyKey(notes, ScoreModel.keyInfo(model.header.find((l) => l.startsWith("K:"))));
    const names = key.flats ? FLAT_NAMES : SHARP_NAMES;
    const chords = (key.minor ? MINOR_TRIADS : MAJOR_TRIADS).map(([step, minor, common], degree) => {
      const root = (key.tonic + step) % 12;
      return { degree, root, tones: [root, (root + (minor ? 3 : 4)) % 12, (root + 7) % 12], common, name: names[root] + (minor ? "m" : "") };
    });
    // Segments: a bar, or its halves when it is four beats long or more and splits evenly.
    const beat = tl.unit / 4;
    const segments = [];
    for (const bar of tl.bars) {
      if (bar.units >= 4 * beat && bar.units % 2 === 0) segments.push([bar.u0, bar.u0 + bar.units / 2], [bar.u0 + bar.units / 2, bar.u1]);
      else segments.push([bar.u0, bar.u1]);
    }
    const fit = segments.map(([s, e]) => {
      const weights = new Map();
      let total = 0;
      for (const n of notes) {
        const over = Math.min(n.u1, e) - Math.max(n.u0, s);
        if (over <= 0) continue;
        const w = over * (n.u0 === s ? 1.5 : 1);
        weights.set(n.midi % 12, (weights.get(n.midi % 12) || 0) + w);
        total += w;
      }
      return chords.map((c) => {
        if (!total) return 0;
        let score = 0;
        for (const [pc, w] of weights) score += (pc === c.root ? 1.15 : c.tones.includes(pc) ? 1 : -0.55) * w;
        return score / total;
      });
    });
    const count = segments.length;
    if (!count) return { abc, count: 0, key: "" };
    const local = (i, c) => fit[i][c] + 0.15 * chords[c].common + (i === 0 && c === 0 ? 0.3 : 0) + (i === count - 1 && c === 0 ? 0.3 : 0);
    const dominant = (k) => chords[k].root === (key.tonic + 7) % 12;
    const move = (a, b) => (a === b ? 0 : -0.3) + (dominant(a) && b === 0 ? 0.12 : 0);
    let best = chords.map((_, c) => local(0, c));
    const back = [];
    for (let i = 1; i < count; i++) {
      const from = chords.map((_, c) => chords.reduce((k, _, a) => (best[a] + move(a, c) > best[k] + move(k, c) ? a : k), 0));
      back.push(from);
      best = chords.map((_, c) => best[from[c]] + move(from[c], c) + local(i, c));
    }
    let c = best.reduce((k, v, i) => (v > best[k] ? i : k), 0);
    const path = [c];
    for (let i = back.length - 1; i >= 0; i--) { c = back[i][c]; path.unshift(c); }
    const line = [];
    path.forEach((ch, i) => { if (!i || ch !== path[i - 1]) line.push({ u: segments[i][0], name: chords[ch].name }); });
    const out = ScoreModel.placeChords(ScoreModel.withoutChords(model), line);
    return { abc: ScoreModel.serialize(out).text, count: line.length, key: key.name };
  }

  // ---- the song model

  // The studio makes songs with two models that read the same score layout (Vocal sung, Ins played,
  // chord names, "% section" comments) but differ around it. A compiled request is in YuE2's form;
  // forModel turns it into the chosen model's. ACE-Music V1 Flash (worker/ace.py) reads the style as
  // its caption and finds the language in the lyrics itself (the "Turkish" compile puts at the head
  // of the style for YuE2 goes), follows the score with its chords as written (no cot), takes the
  // song's tempo, key and metre from the score's header, and reads at most 4096 characters of style
  // and lyrics together.
  const MODELS = { yue2: "YuE2", ace: "ACE-Music" };
  const ACE_TEXT = 4096;
  function forModel(compiled, model) {
    if (model !== "ace") return { ...compiled, model: "yue2" };
    const report = compiled.report.filter((r) => !/^Stile dil eklendi/.test(r.text))
      .map((r) => ({ ...r, text: r.text.replace(/ \(mod: (full|melody)\)/g, "").replace(/YuE2/g, "ACE-Music") }));
    let style = compiled.style;
    if (compiled.language) {
      const parts = style.split(",").map((p) => p.trim());
      if (parts[0] === compiled.language) style = parts.slice(1).filter(Boolean).join(", ");
    }
    const total = style.length + compiled.lyrics.length;
    if (total > ACE_TEXT) report.push({ kind: "warn", text: `ACE-Music stil ve sözü birlikte en çok ${ACE_TEXT} karakter okur; bu istek ${total} karakter. Sözü ya da stili kısalt.` });
    return { ...compiled, style, report, language: null, model: "ace", textLength: total };
  }

  return { forModel, MODELS, ACE_TEXT, compile, fromRecording, nameSections, plannedSections, syllableSections, instrumentalVersion, borrowChords, suggestChords, sungNotes, composeStyle, trackPhrase, scopeText, canon, tagText, INSTRUMENTS, FEELS, feelLabel, instrumentLabel };
})();

if (typeof module !== "undefined") module.exports = Arrange;
