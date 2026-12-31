"use strict";
// The timeline editor: the score drawn left to right like a DAW (bars and sections, the melody as
// a piano roll, the syllables as a track under it, the arrangement's instrument tracks below) with
// a playhead that follows the melody synth.
//
// It opens on a source song (the main use: its melody was extracted, the lyrics are laid on it and
// the tracks drawn before an arrangement is made) or on an arrangement (to look at what was made).
// What is saved where:
// - the score (pitches, lengths, section names, which bars are sung or played): on the source song;
//   new arrangements made from it send this score to YuE2 (ScoreModel in score-model.js edits it);
// - the syllables (which note each one sits on, their letters): on the source (or the arrangement),
//   by the unit their note starts on, so they find their notes again after the score changes;
// - the tracks (which instrument plays how, in which bars): on the source.
// YuE2 never sees the syllable layout or the tracks as such: Arrange (arrange.js) turns them into
// the score, lyrics and style it does read.
// Correcting by keys (on screen and on the keyboard) is in pad.js.

const daw = {
  ctx: "job", job: null, item: null, origin: "", model: null, abc: "", tl: null, lyrics: "", map: [], words: null, sylls: [],
  tracks: [], history: [], sel: new Set(), marked: new Set(), anchor: null, tray: null, note: null, bars: null, sung: new Set(),
  pps: 70, pos: 0, playing: false, follow: true, synth: null, startedAt: 0, raf: 0, focus: null, els: null,
  selMode: "word",       // what a click on a syllable takes: syllable, word, line or rest (all from there on)
  full: false,           // chords and instrument tracks shown too
  scoreDirty: false, layoutDirty: false, tracksDirty: false, trackOpen: null,
  layoutFresh: false,   // an automatic layout that was never saved (saving it is offered, closing does not ask)
};
let DAW_LEFT = 84;        // the track names column (narrower on a phone)
const dawNarrow = window.matchMedia("(max-width: 900px), (max-height: 520px)");
const dawTouch = window.matchMedia("(pointer: coarse)");

const dawCount = () => daw.tl.vocal.length;
const dawX = (t) => DAW_LEFT + t * daw.pps;
const fmtTime = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
const dawSectionColor = (k) => `hsl(${(k * 67 + 200) % 360} 55% 42%)`;
const dawTrackColor = (k) => `hsl(${(k * 83 + 140) % 360} 50% 40%)`;
const dawDirty = () => daw.scoreDirty || daw.layoutDirty || daw.tracksDirty;
const dawMsg = (text) => { $("daw-msg").textContent = text || ""; };

// The note of every syllable on a score, from a saved layout (null = on no note). Without one (or
// for other lyrics) the lyrics are laid out along the melody's phrases.
function layoutMap(abc, lyrics, layout) {
  const total = LyricsLayout.allSyllables(lyrics).length;
  if (layout && layout.at && layout.at.length === total) {
    try { return Timeline.mapFromOnsets(Timeline.build(abc), layout.at); } catch (error) { /* laid out below */ }
  }
  if (layout && (layout.map || layout.starts && layout.starts.length || layout.holds && layout.holds.length)) {
    const words = LyricsLayout.layOut(abc, lyrics, layout);
    return LyricsLayout.toMap(words, total);
  }
  try { return Align.autoAlign(Timeline.build(abc), lyrics); } catch (error) { return new Array(total).fill(null); }
}

// From an arrangement's score window: the score this arrangement was made with. Saving an edited
// score keeps it as a new eser tasarımı of its source.
async function openDaw() {
  const job = score.job;
  const item = scoreSource();
  const lyrics = score.layout.lyrics ?? job.lyrics_sent ?? job.lyrics ?? "";
  stopScore();
  daw.design = null;
  startDaw({ ctx: "job", job, item, origin: "bu düzenlemenin notası", abc: score.abc, lyrics, map: layoutMap(score.abc, lyrics, score.layout), tracks: [], title: job.title });
}

// An eser tasarımı of a source: its score, lyrics, layout and tracks. `lyrics`: the lyrics typed in
// the form when they differ from the design's (laid out afresh and saved on it with the layout).
async function openDesignDaw(item, design, lyrics = design.lyrics || "") {
  try {
    await loadAbcjs();
    const abc = await designAbc(design);
    const own = lyrics === (design.lyrics || "");
    daw.design = design;
    const opened = startDaw({
      ctx: "source", job: null, item, abc, lyrics, title: `${item.name} · ${design.name}`,
      origin: `eser tasarımı «${design.name}»`,
      map: layoutMap(abc, lyrics, own && design.lyrics_layout ? LyricsLayout.normalize(design.lyrics_layout) : null),
      melisma: own && design.lyrics_layout && design.lyrics_layout.at ? design.lyrics_layout.melisma : null,
      tracks: JSON.parse(JSON.stringify(design.tracks || [])).map((t) => ({ ...t, id: t.id || dawId() })),
    });
    if (!opened) return;
    // An automatic layout is offered for saving like an edited one (the design's summary then
    // counts it as placed).
    const at = own && design.lyrics_layout && design.lyrics_layout.at;
    if (!(at && at.length === daw.map.length) && daw.map.length) { daw.layoutFresh = true; renderDawBar(); }
    if (!own) { daw.layoutDirty = true; renderDawBar(); }
    // A design opened for the first time (no layout yet) whose transcription sits off the beat:
    // YuE2 reads the notes as written, so they are put on the beat first (ScoreModel.tidy) and the
    // syllables laid out on the tidied notes. Both steps can be undone.
    const grid = ScoreModel.gridCheck(daw.model);
    if (own && daw.layoutFresh && grid.notes && (grid.offGrid / grid.notes > 0.2 || grid.meterChanges)) {
      tidyDaw();
      daw.sel.clear();
      dawChange({ map: Align.autoAlign(daw.tl, daw.lyrics), lyrics: daw.lyrics });
      const now = ScoreModel.gridCheck(daw.model);
      dawMsg(`Transkripsiyon vuruştan kaymıştı (vuruş dışında başlayan ${grid.offGrid}/${grid.notes} vokal notası${grid.meterChanges ? `, ${grid.meterChanges} farklı ölçü` : ""}); notalar vuruşa hizalandı (şimdi ${now.offGrid}) ve heceler yeniden yerleştirildi. Dinleyip kontrol et; istemezsen "Geri al" ile iki adım geri dön. Kaydet ile eser tasarımına yazılır.`);
    }
    if (!own) dawMsg("Formdaki söz (eser tasarımında kayıtlı olandan farklı) melodiye otomatik yerleştirildi; Kaydet ile söz de eser tasarımına kaydedilir.");
  } catch (error) { report(error); }
}

async function fetchText(url, what) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${what} alınamadı (${response.status})`);
  return response.text();
}

const dawId = () => Math.random().toString(36).slice(2, 10);

function startDaw({ ctx, job, item, origin, abc, lyrics, map, melisma = null, tracks, title }) {
  let model, tl;
  try {
    model = ScoreModel.parse(abc);
    tl = Timeline.fromModel(model);
  } catch (error) {
    const message = `Zaman çizgisi açılamadı: ${error.message}`;
    if (ctx === "job") $("score-status").textContent = message; else report(new Error(message));
    return false;
  }
  Object.assign(daw, { ctx, job, item, origin, abc, model, tl, lyrics, map, melisma, tracks, history: [], sel: new Set(), marked: new Set(), anchor: null, tray: null,
    note: null, bars: null, pos: 0, focus: null, wordsKey: null, scoreDirty: false, layoutDirty: false, tracksDirty: false, trackOpen: null, layoutFresh: false,
    walk: null, multi: false, padMode: "note" });
  if (daw.map.length !== LyricsLayout.allSyllables(lyrics).length) daw.map = Align.autoAlign(tl, lyrics);
  // Zoom so a typical note is wide enough for its syllable.
  const lengths = tl.vocal.map((n) => n.t1 - n.t0).sort((a, b) => a - b);
  daw.pps = lengths.length ? Math.max(40, Math.min(400, (dawTouch.matches ? 44 : 34) / lengths[Math.floor(lengths.length / 2)])) : 70;
  const unit = ScoreModel.unitDenominator(model);
  // Lengthen/shorten steps a musician thinks in, as L: units (only the ones the grid can hold).
  $("daw-step").replaceChildren(...[[16, "1/16"], [8, "1/8"], [4, "1/4"]]
    .filter(([den]) => unit % den === 0).map(([den, name]) => new Option(`adım ${name}`, String(unit / den))));
  if (unit % 8 === 0) $("daw-step").value = String(unit / 8);   // new notes and drags in eighths
  $("daw-title").textContent = title;
  $("daw").classList.toggle("source-mode", ctx === "source");
  const laid = daw.design && daw.design.lyrics_layout && daw.design.lyrics_layout.at;
  dawMsg(ctx === "source" && !(laid && laid.length === daw.map.length) && daw.map.length
    ? "Heceler melodiye otomatik yerleşti. Yanlış duran bir notaya ya da heceye dokun, tuşlarla düzelt."
    : "");
  const full = localStorage.getItem("yue.dawFull");
  daw.full = full != null ? full === "1" : tracks.length > 0 && !dawNarrow.matches;
  $("daw").classList.toggle("no-side", dawNarrow.matches);
  closeTrackEditor();
  $("daw").showModal();
  renderDaw();
  renderDawWords();
  $("daw-scroll").scrollLeft = 0;
  // The first sung note in view, ready to be corrected.
  if (tl.vocal.length) scrollDawTo(tl.vocal[0].t0);
  return true;
}

function carryMap(fromTl, toTl, map) {
  try { return Timeline.mapFromOnsets(toTl, Timeline.onsets(fromTl, map)); } catch (error) { return map.map(() => null); }
}

// ---- drawing

function el(tag, className, style, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (style) Object.assign(node.style, style);
  if (text != null) node.textContent = text;
  return node;
}

function lane(name, height, extraClass = "") {
  const row = el("div", "daw-lane " + extraClass, { height: height + "px" });
  row.append(el("div", "daw-label", null, name));
  return row;
}

// Bars as one set, and back to [from, to] ranges.
const barSet = (ranges, count) => {
  const on = new Set();
  for (const [a, b] of ranges || [[0, count - 1]]) for (let i = a; i <= b && i < count; i++) on.add(i);
  return on;
};
function toRanges(on) {
  const out = [];
  for (const b of [...on].sort((x, y) => x - y)) {
    const last = out[out.length - 1];
    if (last && last[1] === b - 1) last[1] = b; else out.push([b, b]);
  }
  return out;
}

// The section a syllable is in: in a source song the score's (where it is sung), else its lyric tag.
const sylSection = (g) => (daw.secOf ? daw.secOf[g] : daw.sylls[g].section);
const sylSectionName = (g) => (daw.secOf ? Arrange.tagText(daw.sections[daw.secOf[g]].label)
  : daw.words.sections[daw.sylls[g].section].tag || "söz");
const sectionSyllables = (k) => daw.sylls.filter((s) => sylSection(s.index) === k).map((s) => s.index);

function trackName(track) {
  return Arrange.instrumentLabel[track.instrument] || track.instrument || "enstrüman";
}

function renderDaw() {
  const { tl } = daw;
  DAW_LEFT = dawNarrow.matches ? 40 : 84;
  $("daw").style.setProperty("--daw-left", DAW_LEFT + "px");
  daw.ask = null;   // a question next to a note goes with the drawing it was asked on
  const words = LyricsLayout.layOut(daw.abc, daw.lyrics, LyricsLayout.normalize({ map: daw.map }));
  daw.words = words;
  const sylls = LyricsLayout.allSyllables(daw.lyrics);
  daw.sylls = sylls;
  // How many notes each syllable is sung over, where it was set by hand (null = automatic); an
  // edit of the lyrics carries them over to the syllables it left as they were.
  if (!Array.isArray(daw.melisma) || daw.melisma.length !== sylls.length) daw.melisma = sylls.map(() => null);
  daw.sung = sylls.length ? Arrange.sungNotes(daw.map, sylls, tl, daw.melisma) : new Set();
  const width = dawX(tl.duration) + 40;
  const lanes = el("div", "daw-lanes", { width: width + "px" });
  daw.els = { notes: new Map(), sylls: new Map(), lanes };

  // Ruler: bar numbers and seconds; a click moves the playhead.
  const ruler = lane("", 26, "daw-ruler");
  const step = [1, 2, 5, 10, 15, 30].find((s) => s * daw.pps >= 60) || 60;
  for (let t = 0; t <= tl.duration; t += step) ruler.append(el("div", "daw-tick", { left: dawX(t) + "px" }, fmtTime(t).replace(/\.\d$/, "")));
  const barEvery = Math.max(1, Math.ceil(28 / ((tl.bars[0] ? tl.bars[0].t1 - tl.bars[0].t0 : 1) * daw.pps)));
  tl.bars.forEach((bar, b) => {
    if (b % barEvery === 0) ruler.append(el("div", "daw-barno", { left: dawX(bar.t0) + "px" }, String(b + 1)));
  });

  // Score sections (what YuE2 is told is intro, verse, …); a click or a drag selects bars. In a
  // source song they are shown as the arrangement sends them: the score's names with their edges
  // where the singing starts and stops, the lyrics grouped by them (their own tags are not used).
  const planned = daw.ctx === "source" ? Arrange.plannedSections(tl, daw.model, daw.lyrics, daw.map, daw.melisma) : null;
  daw.sections = planned ? planned.sections : tl.sections;
  daw.secOf = planned ? planned.of : null;
  const sections = lane("Bölüm", 24, "daw-sections");
  for (const section of daw.sections) {
    const block = el("div", "daw-section" + (section.sung ? " sung" : ""), {
      left: dawX(section.t0) + "px", width: (section.t1 - section.t0) * daw.pps - 2 + "px",
    });
    const name = el("span", null, null, `${section.label || "adsız"} `);   // stays in view while its section does
    name.append(Icons.node(section.sung ? "mic" : "piano"));
    block.append(name);
    block.title = `${planned ? "YuE2'ye gidecek bölüm" : "Notadaki bölüm"}: ${section.label || "adsız"}, ölçü ${section.from + 1}–${section.to + 1} (${section.sung ? "söylenen" : "yalnız enstrüman"}). Tıkla ya da sürükle: ölçüleri seç`;
    block.dataset.from = section.from;
    block.dataset.to = section.to;
    sections.append(block);
  }

  // The song's chords (from the melody extraction): where each starts. They stay where they are in
  // the song when notes are edited; a paste moves the ones after it on with the music.
  const chordLane = daw.full && tl.chords.length ? lane("Akor", 20, "daw-chords") : null;
  if (chordLane) {
    tl.chords.forEach((chord, i) => {
      const next = tl.chords[i + 1];
      const end = next ? next.t0 : tl.duration;
      const box = el("div", "daw-chord", { left: dawX(chord.t0) + "px", width: Math.max(14, (end - chord.t0) * daw.pps - 2) + "px" }, chord.name);
      box.title = `${chord.name} · ölçü ${chord.bar + 1}${daw.design && daw.design.harmony === "free" ? " (bu eser tasarımı akorları göndermiyor)" : ""}`;
      chordLane.append(box);
    });
  }

  // Piano roll: vocal notes over faded instrument notes; vocal rests along the bottom.
  const pitches = [...tl.vocal, ...tl.ins].map((n) => n.midi);
  let top = pitches.length ? Math.max(...pitches) + 3 : 75, low = pitches.length ? Math.min(...pitches) - 3 : 52;
  while (top - low < 16) { top++; low--; }
  // The roll takes the height the other lanes leave free.
  const sylHeight = dawTouch.matches ? 46 : 34;
  const trackHeight = daw.full && daw.ctx === "source" ? 22 + daw.tracks.length * 30 : 0;
  const free = $("daw-scroll").clientHeight - 26 - 24 - (chordLane ? 20 : 0) - (daw.ctx === "source" ? 0 : 20) - sylHeight - 8 - trackHeight;
  const row = Math.max(dawTouch.matches ? 10 : 5, Math.min(20, Math.floor((free - 10) / (top - low + 1))));
  const rollHeight = (top - low + 1) * row + 10;
  const roll = lane("Melodi", rollHeight, "daw-roll");
  daw.rollGeom = { el: roll, top, row };
  for (let m = low; m <= top; m++) if (m % 12 === 0) roll.append(el("div", "daw-c-line", { top: (top - m) * row + row - 1 + "px" }, `C${m / 12 - 1}`));
  for (const bar of tl.bars) roll.append(el("div", "daw-bar-line", { left: dawX(bar.t0) + "px" }));
  const span = (item) => ({ left: dawX(item.t0) + "px", width: Math.max(3, (item.t1 - item.t0) * daw.pps - 1) + "px" });
  const picked = (item) => daw.note && daw.note.voice === item.voice && daw.note.bar === item.bar && daw.note.k === item.k;
  const tag = (node, item) => {
    Object.assign(node.dataset, { voice: item.voice, bar: item.bar, k: item.k, u0: item.u0 });
    if (item.midi != null && daw.marked.has(noteKey(item))) node.classList.add("marked");
    return node;
  };
  // The edges of a note: drag one to lengthen or shorten the note on that side.
  const grip = (box) => { box.append(el("div", "rz rz-left", null), el("div", "rz", null)); return box; };
  for (const note of tl.ins) {
    const box = tag(el("div", "daw-ins" + (picked(note) ? " picked" : ""), { ...span(note), top: (top - note.midi) * row + "px", height: row - 1 + "px" }), note);
    box.title = `${note.name} · Enstrüman · ölçü ${note.bar + 1} · sürükle: taşı (Shift: devamıyla) · uçlarını çek: uzat/kısalt`;
    roll.append(grip(box));
  }
  const hasLyrics = sylls.length > 0;
  for (const note of tl.vocal) {
    const slot = words.slots[note.number];
    const state = slot && !slot.hold ? " sung" : daw.sung.has(note.number) ? " held" : hasLyrics ? " unsung" : "";
    const box = tag(el("div", "daw-note" + state + (picked(note) ? " picked" : ""),
      { ...span(note), top: (top - note.midi) * row + "px", height: row - 1 + "px" }), note);
    box.dataset.n = note.number;
    box.title = `${note.name} · ölçü ${note.bar + 1} · ${fmtTime(note.t0)} · sürükle: taşı (Shift: devamıyla) · uçlarını çek: uzat/kısalt${state === " unsung" ? " · hecesi yok: düzenlemede ölçü tümüyle hecesizse enstrümana verilir, değilse YuE2 mırıldanabilir" : ""}`;
    if (slot && !slot.hold && slot.index.some((g) => daw.sel.has(g))) box.classList.add("selected");
    roll.append(grip(box));
    daw.els.notes.set(note.number, box);
  }
  for (const rest of tl.rests.vocal) {
    const box = tag(el("div", "daw-rest" + (picked(rest) ? " picked" : ""), { ...span(rest), top: rollHeight - 8 + "px" }), rest);
    box.title = `Sus · ölçü ${rest.bar + 1}`;
    roll.append(box);
  }

  // Lyric sections: where each [Verse], [Chorus] … of the lyrics is sung; a click selects it. Not
  // in a source song, whose lyrics take their sections from the score.
  const lyricLane = daw.secOf ? null : lane("Söz bölümü", 20, "daw-lyric-lane");
  if (lyricLane) words.sections.forEach((section, k) => {
    if (!section.placed) return;
    const t0 = tl.vocal[section.start].t0, t1 = tl.vocal[section.end - 1].t1;
    const missing = section.count - section.placed;
    const block = el("div", "daw-lyric-section", { left: dawX(t0) + "px", width: Math.max(20, (t1 - t0) * daw.pps - 2) + "px", background: dawSectionColor(k) },
      `${section.tag || "söz"}${missing ? " " : ""}`);
    if (missing) block.append(Icons.node("triangle-alert"), String(missing));
    block.dataset.section = k;
    block.title = `${section.tag || "söz"}: ${section.count} hece${missing ? `, ${missing} hece notaya düşmüyor` : ""}. Tıkla: bu bölümün bütün hecelerini seç`;
    lyricLane.append(block);
  });

  // Syllables: one block per syllable on its note (two on one note share it); held notes get a line.
  const syl = lane("Hece", sylHeight, "daw-syl-lane");
  words.slots.forEach((slot, n) => {
    const note = tl.vocal[n];
    if (!slot || !note) return;
    const w = (note.t1 - note.t0) * daw.pps;
    if (slot.hold) return;   // drawn below when the arrangement sings it
    slot.index.forEach((g, i) => {
      const part = w / slot.index.length;
      const block = el("div", "daw-syl" + (daw.sel.has(g) ? " selected" : "") + (sylls[g].joined ? " joined" : ""), {
        left: dawX(note.t0) + i * part + "px", width: Math.max(14, part - 2) + "px", borderColor: dawSectionColor(sylSection(g)),
      }, sylls[g].text);
      block.dataset.g = g;
      block.title = `${sylls[g].text} · ${sylSectionName(g)} · ölçü ${note.bar + 1}`;
      syl.append(block);
      daw.els.sylls.set(g, block);
    });
  });
  // Held syllables: the melisma line on the notes a syllable is sung over (as the arrangement sends
  // them), solid where it was set by hand. Its end has a grip: drag it to set how far the syllable
  // is held, double-click it to leave that to the arrangement again.
  const lastOn = new Map();   // note → the last syllable on it
  daw.map.forEach((n, g) => { if (n != null) lastOn.set(n, g); });
  for (const [n, g] of lastOn) {
    let end = n;
    while (daw.sung.has(end + 1) && !lastOn.has(end + 1)) end++;
    const set = daw.melisma[g] != null;
    for (let x = n + 1; x <= end; x++) {
      const note = tl.vocal[x];
      syl.append(el("div", "daw-hold" + (set ? " set" : ""), { left: dawX(note.t0) + "px", width: Math.max(2, (note.t1 - note.t0) * daw.pps - 1) + "px" }));
    }
    const grip = el("div", "daw-melisma" + (set ? " set" : ""), { left: dawX(tl.vocal[end].t1) - 5 + "px" });
    grip.dataset.g = g;
    grip.title = `«${sylls[g].text}» ${end - n + 1} notada söyleniyor${set ? "" : " (otomatik)"}. Sürükle: kaç notaya uzansın · çift tık: otomatiğe bırak`;
    syl.append(grip);
  }

  lanes.append(...[ruler, sections, chordLane, roll, lyricLane, syl].filter(Boolean));

  // Instrument tracks (source songs only): what plays how, and where (painted bars).
  if (daw.full && daw.ctx === "source") {
    const head = lane("", 22, "daw-tracks-head");
    const add = el("button", "daw-track-add", null, "+ İz ekle");
    add.type = "button";
    add.title = "Bir enstrüman izi ekle: hangi enstrüman, nasıl ve nerede çalsın";
    head.querySelector(".daw-label").replaceChildren(add);
    head.append(el("div", "daw-tracks-hint small", { left: DAW_LEFT + 8 + "px" }, daw.tracks.length
      ? "Şeritte tıkla: 1 ölçü · sürükle: istediğin kadar · çubuğun ucunu çek: uzat/kısalt · ortasından çek: taşı · çift tık: sil · Shift+tık: bütün bölüm · ada tıkla: enstrüman ve çalış"
      : "İz ekle: örn. coşkulu yaylılar nakaratlarda, yumuşak piyano baştan sona. YuE2'ye stil metni olarak gider."));
    lanes.append(head);
    daw.tracks.forEach((track, k) => {
      const row = lane("", 30, "daw-track");
      row.dataset.track = k;
      const label = row.querySelector(".daw-label");
      label.classList.add("daw-track-label");
      label.style.borderLeft = `4px solid ${dawTrackColor(k)}`;
      label.textContent = trackName(track);
      label.title = `${Arrange.trackPhrase(track, daw.sections, tl.bars.length)}\nTıkla: düzenle`;
      for (const s of daw.sections) row.append(el("div", "daw-track-sep", { left: dawX(s.t0) + "px" }));
      const ranges = track.bars || [[0, tl.bars.length - 1]];
      ranges.forEach(([a, b], r) => {
        if (a >= tl.bars.length) return;
        const z = Math.min(b, tl.bars.length - 1);
        const block = el("div", "daw-track-block", {
          left: dawX(tl.bars[a].t0) + "px", width: Math.max(4, (tl.bars[z].t1 - tl.bars[a].t0) * daw.pps - 2) + "px", background: dawTrackColor(k),
        }, [...(track.feel || []).map((f) => Arrange.feelLabel[f] || f), track.lead ? "melodi" : ""].filter(Boolean).join(", ") || trackName(track));
        block.dataset.r = r;
        block.title = `ölçü ${a + 1}–${z + 1} · uçlarından çek: uzat/kısalt · ortasından çek: taşı · çift tık: sil`;
        block.append(el("div", "tb-edge tb-left"), el("div", "tb-edge tb-right"));
        row.append(block);
      });
      if (!ranges.length) row.append(el("div", "daw-track-empty small", { left: DAW_LEFT + 8 + "px" }, "Bu iz henüz hiçbir yerde çalmıyor: başlayacağı ölçüye tıkla ya da sürükle"));
      lanes.append(row);
    });
  }

  if (daw.bars) {
    const [a, b] = daw.bars;
    lanes.append(el("div", "daw-range", { left: dawX(tl.bars[a].t0) + "px", width: (tl.bars[b].t1 - tl.bars[a].t0) * daw.pps + "px" }));
  }
  const head = el("div", "daw-playhead");
  const knob = el("div", "daw-playhead-grip");
  knob.title = "Sürükle: çalma çizgisini taşı (notaların başına yapışır) · ⌘V buraya yapıştırır";
  head.append(knob);
  daw.els.playhead = head;
  lanes.append(head);
  const scroll = $("daw-scroll");
  const left = scroll.scrollLeft;
  scroll.replaceChildren(lanes);
  scroll.scrollLeft = left;
  placePlayhead();
  renderDawTray();
  renderDawBar();
  if (daw.wordsKey !== wordsKey()) renderDawWords(); else refreshDawWords();
}

// A selection change only recolours: redrawing would replace the block under a double click.
function refreshDawSelection() {
  for (const [g, block] of daw.els.sylls) block.classList.toggle("selected", daw.sel.has(g));
  for (const [n, box] of daw.els.notes) {
    const slot = daw.words.slots[n];
    box.classList.toggle("selected", !!(slot && slot.index && slot.index.some((g) => daw.sel.has(g))));
  }
  renderDawTray();
  renderDawBar();
  refreshDawWords();
}

// Syllables on no note: the lyrics have more syllables than the melody there.
function renderDawTray() {
  const sylls = daw.sylls;
  const loose = daw.map.map((n, g) => (n == null ? g : -1)).filter((g) => g >= 0);
  $("daw-tray").classList.toggle("hidden", !loose.length);
  if (!loose.length) return;
  const chips = loose.slice(0, 80).map((g) => {
    const chip = el("button", "daw-loose" + (daw.tray === g || daw.sel.has(g) ? " on" : ""), null, sylls[g].text);
    chip.type = "button";
    chip.title = `${sylSectionName(g)}: notaya düşmüyor. Tutup bir vokal notasının üstüne sürükle (ya da tıkla, sonra notaya tıkla); çift tıkla: harfleri düzelt.`;
    // Dragged onto the timeline it goes on the note it is dropped on; a click picks it, and a
    // click on a vocal note then puts it there.
    chip.onpointerdown = (event) => {
      if (event.button) return;
      event.preventDefault();
      const x0 = event.clientX, y0 = event.clientY, was = daw.tray;
      Object.assign(daw, { tray: null, note: null, bars: null, anchor: g });
      daw.sel = new Set([g]);
      window.addEventListener("pointerup", (e) => {
        if (Math.hypot(e.clientX - x0, e.clientY - y0) >= 4) return;
        daw.tray = was === g ? null : g;
        daw.sel.clear();
        refreshDawSelection();
        for (const other of $("daw-tray").querySelectorAll(".daw-loose")) other.classList.toggle("on", other === chip && daw.tray === g);
      }, { once: true });
      dragSelection(event, g, { fromPanel: true });
    };
    chip.ondblclick = () => editDawSyllable(g, chip);
    return chip;
  });
  $("daw-tray").replaceChildren(el("span", "muted small", null, `Notaya düşmeyen ${loose.length} hece:`), ...chips);
}

// ---- the lyrics panel: every line and word; click to select, drag onto the timeline to place

function renderDawWords() {
  const { lines, sylls } = Align.lyricLines(daw.lyrics);
  const box = $("daw-words");
  const out = [];
  let section = -1;
  daw.wordsKey = wordsKey();
  for (const line of lines) {
    // In a source song the headings are the score's sections the lines are sung in.
    const at = sylSection(line.gs[0]);
    if (at !== section) {
      section = at;
      const head = el("div", "dw-section", { borderColor: dawSectionColor(section) }, sylSectionName(line.gs[0]));
      head.dataset.section = section;
      head.title = "Tıkla: bu bölümün bütün hecelerini seç";
      out.push(head);
    }
    const row = el("div", "dw-line");
    const grip = el("span", "dw-grip", null, "⋮⋮");
    grip.dataset.line = line.gs.join(",");
    grip.title = "Bütün satırı seç; sürükleyip satırın başlayacağı notaya bırak";
    row.append(grip);
    let k = 0;
    while (k < line.gs.length) {
      const g = line.gs[k];
      const word = Align.wordOf(sylls, g).filter((x) => line.gs.includes(x));
      const span = el("span", "dw-word");
      span.dataset.gs = word.join(",");
      span.textContent = word.map((x) => sylls[x].text).join("");
      row.append(span, " ");
      k += word.length;
    }
    const count = el("span", "dw-count muted", null, String(line.gs.length));
    count.title = `${line.gs.length} hece`;
    row.append(count);
    out.push(row);
  }
  if (!lines.length) out.push(el("p", "muted small", null, "Bu bestenin sözü yok. «Yaz» sekmesinde yaz; heceler melodiye kendiliğinden yerleşir."));
  box.replaceChildren(...out);
  if (document.activeElement !== $("daw-lyrics-text")) $("daw-lyrics-text").value = daw.lyrics;
  refreshDawWords();
}

// What the lyrics panel's headings depend on.
const wordsKey = () => (daw.secOf ? daw.secOf.join() + "|" + daw.sections.map((s) => s.label).join() : "");

function refreshDawWords() {
  for (const span of document.querySelectorAll("#daw-words .dw-word")) {
    const gs = span.dataset.gs.split(",").map(Number);
    span.classList.toggle("selected", gs.some((g) => daw.sel.has(g)));
    const loose = gs.filter((g) => daw.map[g] == null).length;
    span.classList.toggle("loose", loose === gs.length);
    span.classList.toggle("part", loose > 0 && loose < gs.length);
    const n = daw.map[gs[0]];
    span.title = n == null ? "Notaya yerleşmemiş: sürükleyip bırak" : `ölçü ${daw.tl.vocal[n].bar + 1} · ${fmtTime(daw.tl.vocal[n].t0)}`;
  }
}

const DURATION_NAMES = { "1/16": "onaltılık", "1/8": "sekizlik", "3/16": "noktalı sekizlik", "1/4": "dörtlük",
  "3/8": "noktalı dörtlük", "1/2": "ikilik", "3/4": "noktalı ikilik", "1/1": "birlik" };

function durationText(units) {
  const whole = ScoreModel.unitDenominator(daw.model);
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const g = gcd(units, whole);
  const fraction = `${units / g}/${whole / g}`;
  return DURATION_NAMES[fraction] ? `${DURATION_NAMES[fraction]} (${fraction})` : fraction;
}

// The picked note as the score model sees it: { rest, midi, dur, tieOut, contIn, … }.
function dawPicked() {
  const pick = daw.note;
  if (!pick) return null;
  const bar = ScoreModel.voiceNotes(daw.model, pick.voice)[pick.bar];
  return (bar && bar.notes[pick.k]) || null;
}

// YuE2 matches lyric sections to the score's sung sections by name and order. A source song sends
// both as the timeline shows them (the lyrics are tagged by the sections they are sung in), so
// only syllables on no note are worth a word there.
function compareText() {
  const placed = daw.map.filter((n) => n != null).length;
  if (daw.ctx === "source") {
    if (!daw.map.length) return { text: "", warn: false };
    const missing = daw.map.length - placed;
    return missing
      ? { text: `${missing} hece notaya yerleşmedi (aşağıda): YuE2'ye önündeki hecenin bölümünde gider ama yerini kendisi seçer. Notaya sürükle.`, warn: true }
      : { text: `${placed} hecenin hepsi bir notada. YuE2'ye zaman çizgisindeki gibi gider: bölümler Bölüm şeridindeki gibi, söz bu bölümlere göre etiketlenir (sözdeki etiketler kullanılmaz), hecesiz notalar enstrümana geçer.`, warn: false };
  }
  const scoreNames = daw.tl.sections.filter((s) => s.sung).map((s) => LyricsLayout.sectionName(s.label));
  const lyricNames = LyricsLayout.lyricSections(daw.lyrics).map((s) => s.name);
  if (!lyricNames.length) return { text: "", warn: false };
  const both = `Notada söylenen: ${scoreNames.join(" → ") || "—"} · Sözde: ${lyricNames.join(" → ")}`;
  if (scoreNames.join() === lyricNames.join()) return { text: both, warn: false };
  const hints = [];
  if (scoreNames[0] === "intro" && lyricNames[0] !== "intro") hints.push("introda söylenen nota var: giriş enstrümanla çalınacaksa intro ölçülerini seçip Vokal ⇄ Enstrüman yap");
  const missing = [...new Set(lyricNames.filter((name) => !scoreNames.includes(name)))];
  if (missing.length) hints.push(`sözde olup notada olmayan bölüm: ${missing.join(", ")}; ölçüleri seçip bölüm adını ver`);
  return { text: `Sıra farklı (YuE2 sözleri bölümlere kendisi dağıtır). ${both}${hints.length ? ` · ${hints.join("; ")}` : ""}`, warn: true };
}

function renderDawBar() {
  $("daw-undo").disabled = !daw.history.length;
  const grid = ScoreModel.gridCheck(daw.model);
  const loose = grid.offGrid + grid.meterChanges;
  const off = grid.notes > 0 && (grid.offGrid / grid.notes > 0.2 || grid.meterChanges > 0);
  Icons.set($("daw-tidy"), "magnet", loose ? `Notaları vuruşa hizala (${loose} kaymış)` : "Notaları vuruşa hizala");
  $("daw-tidy").classList.toggle("attention", off);
  $("daw-more-btn").classList.toggle("attention", off);
  $("daw-save").disabled = !dawDirty() && !daw.layoutFresh;
  $("daw-title").title = `${$("daw-title").textContent} · nota: ${daw.origin}${daw.scoreDirty ? " (değişti)" : ""}`;
  Icons.set($("daw-play"), daw.playing ? "pause" : "play");
  $("daw-time").textContent = `${fmtTime(daw.pos)} / ${fmtTime(daw.tl.duration)}`;
  renderPad();
}

// ---- playhead and sound

function placePlayhead() {
  const head = daw.els && daw.els.playhead;
  if (head) head.style.transform = `translateX(${dawX(daw.pos)}px)`;
  $("daw-time").textContent = `${fmtTime(daw.pos)} / ${fmtTime(daw.tl.duration)}`;
  // The note under the playhead lights up with its syllable.
  const note = daw.tl.vocal.find((v) => v.t0 <= daw.pos && daw.pos < v.t1);
  const number = daw.playing && note ? note.number : null;
  if (number === daw.focus) return;
  for (const node of document.querySelectorAll("#daw .playing")) node.classList.remove("playing");
  daw.focus = number;
  if (number == null) return;
  const box = daw.els.notes.get(number);
  if (box) box.classList.add("playing");
  const slot = daw.words.slots[number];
  if (slot && slot.index) for (const g of slot.index) { const s = daw.els.sylls.get(g); if (s) s.classList.add("playing"); }
}

// One note, to hear a pitch while correcting it.
async function playPitch(midi) {
  try {
    score.audio = score.audio || new (window.AudioContext || window.webkitAudioContext)();
    await score.audio.resume();
    if (ABCJS.synth.registerAudioContext) ABCJS.synth.registerAudioContext(score.audio);
    await ABCJS.synth.playEvent([{ pitch: midi, volume: 90, start: 0, duration: 0.6, instrument: 0, gap: 0 }], [], 1000);
  } catch (error) { console.warn(error); }
}

async function dawSynth() {
  if (daw.synth) return daw.synth;
  score.audio = score.audio || new (window.AudioContext || window.webkitAudioContext)();
  await score.audio.resume();
  const synth = new ABCJS.synth.CreateSynth();
  const { on } = chordSound;
  await synth.init({ visualObj: ABCJS.renderAbc("daw-hidden", daw.abc)[0], audioContext: score.audio, options: chordSound.options() });
  await synth.prime();
  if (on !== chordSound.on) return dawSynth();   // switched while the sounds were loading
  daw.synth = synth;
  return synth;
}

async function dawPlay() {
  if (daw.playing) { dawPause(); return; }
  $("daw-play").disabled = true;
  try {
    const synth = await dawSynth();
    if (daw.pos >= daw.tl.duration - 0.05) daw.pos = 0;
    synth.seek(daw.pos, "seconds");
    synth.start();
    daw.follow = true;
    daw.startedAt = score.audio.currentTime - daw.pos;
    daw.playing = true;
    const tick = () => {
      if (!daw.playing) return;
      daw.pos = score.audio.currentTime - daw.startedAt;
      if (daw.pos >= daw.tl.duration) { dawPause(); daw.pos = daw.tl.duration; placePlayhead(); return; }
      placePlayhead();
      // Keep the playhead in view, unless the view was scrolled by hand: then it is left where it is
      // until the playhead comes into it again (or the next play).
      const scroll = $("daw-scroll"), x = dawX(daw.pos);
      const outside = x > scroll.scrollLeft + scroll.clientWidth - 80 || x < scroll.scrollLeft + DAW_LEFT;
      if (!daw.follow && !outside) daw.follow = true;
      if (daw.follow && outside) scroll.scrollLeft = x - DAW_LEFT - 40;
      daw.raf = requestAnimationFrame(tick);
    };
    daw.raf = requestAnimationFrame(tick);
  } catch (error) {
    dawMsg(`Çalınamadı: ${error.message || error}`);
  }
  $("daw-play").disabled = false;
  renderDawBar();
}

function dawPause() {
  if (daw.synth && daw.playing) daw.synth.stop();
  daw.playing = false;
  cancelAnimationFrame(daw.raf);
  placePlayhead();
  renderDawBar();
}

function dawSeek(t) {
  daw.pos = Math.max(0, Math.min(daw.tl.duration, t));
  if (daw.playing) {
    daw.synth.stop();
    daw.synth.seek(daw.pos, "seconds");
    daw.synth.start();
    daw.startedAt = score.audio.currentTime - daw.pos;
  }
  placePlayhead();
}

// ---- editing

function dawSnapshot() {
  const { model, abc, tl, map, melisma, lyrics, note, bars, walk, scoreDirty, layoutDirty, tracksDirty } = daw;
  return { model, abc, tl, map, melisma, lyrics, note, bars, walk, scoreDirty, layoutDirty, tracksDirty, tracks: JSON.parse(JSON.stringify(daw.tracks)) };
}

// A new syllable layout or lyrics (`melisma`: with the hand-set holds changed too).
function dawChange(next) {
  daw.history.push(dawSnapshot());
  const lyricsChanged = next.lyrics !== daw.lyrics;
  if (next.melisma) daw.melisma = next.melisma;
  else if (lyricsChanged) daw.melisma = LyricsLayout.carryBySyllable(daw.lyrics, next.lyrics, daw.melisma);
  daw.map = next.map;
  daw.lyrics = next.lyrics;
  daw.layoutDirty = true;
  dawMsg("");
  renderDaw();
  if (lyricsChanged) renderDawWords();
}

// A new score: the synth must be primed again and the syllables follow their notes by time
// (or keep `keepMap`, when the notes stay in order and only one moved).
// `lyrics`: new lyrics going with it (syllables taken out or put in with the notes); `melisma`: the
// hand-set holds on the new notes, for the syllables as they were before `lyrics`.
function dawScore(model, note, bars, keepMap, lyrics, melisma) {
  const abc = ScoreModel.serialize(model).text;
  const tl = Timeline.build(abc);
  daw.history.push(dawSnapshot());
  const lyricsChanged = lyrics != null && lyrics !== daw.lyrics;
  if (melisma) daw.melisma = melisma;
  if (lyricsChanged) {
    daw.melisma = LyricsLayout.carryBySyllable(daw.lyrics, lyrics, daw.melisma);
    daw.lyrics = lyrics;
    daw.layoutDirty = true;
  }
  const map = keepMap || carryMap(daw.tl, tl, daw.map);
  if (map.some((n, g) => (n == null) !== (daw.map[g] == null))) daw.layoutDirty = true;
  dawPause();
  if (daw.synth) { daw.synth.stop(); daw.synth = null; }
  const lost = map.filter((n) => n == null).length - daw.map.filter((n) => n == null).length;
  Object.assign(daw, { model, abc, tl, map, note, bars: bars === undefined ? daw.bars : bars, scoreDirty: true });
  dawMsg(lost > 0 ? `${lost} hece notasız kaldı (aşağıda sarı): heceye, sonra koyacağın notaya dokun.` : "");
  renderDaw();
  if (lyricsChanged) renderDawWords();
}

const scoreLocked = () => {
  if (daw.item) return false;
  dawMsg("Bu düzenlemenin bir bestesi yok; nota yalnızca bir besteye kaydedilebilir.");
  return true;
};

// ---- lengthening, moving on and adding notes

const stepUnits = () => Number($("daw-step").value) || 1;
const midiText = (midi) => `${["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"][midi % 12]}${Math.floor(midi / 12) - 1}`;

// A vocal note with a syllable on it.
const isSungNote = (n) => { const slot = daw.words && daw.words.slots[n]; return !!(slot && !slot.hold) || daw.sung.has(n); };

// Vocal notes keep their numbers when notes only move (the syllables stay on them); a note added
// before note n pushes the numbers from n on.
const mapAfterInsert = (n) => daw.map.map((m) => (m == null || m < n ? m : m + 1));

// A score change that moves notes on: the syllables keep their notes.
function applyMoveOn(result, voice, message) {
  dawScore(result.model, result.sel ? { voice: result.sel.voice || voice, bar: result.sel.bar, k: result.sel.note } : daw.note, null, daw.map);
  if (message && !$("daw-msg").textContent) dawMsg(message);
}

// The note made to sound from `start` to `end` (one edge moved). Where syllables are, what comes
// after always moves with it (longer pushes on, shorter pulls back). Elsewhere the editor asks:
// move on, or leave the rest in place (a note it now covers sounds together with it).
function resizeDawNote(item, start, end) {
  if (scoreLocked() || (start === item.u0 && end === item.u1)) { renderDaw(); return; }
  const notes = daw.tl[item.voice], at = notes.indexOf(item);
  const before = at > 0 ? notes[at - 1].u1 : 0;
  const after = at + 1 < notes.length ? notes[at + 1].u0 : Infinity;
  const clash = start < before || end > after;
  const lo = Math.min(start, item.u0), hi = Math.max(end, item.u1);
  const sung = item.voice === "vocal" && notes.some((n) => n.u1 > lo && n.u0 < hi && isSungNote(n.number));
  const apply = (mode) => {
    try {
      const result = ScoreModel.resizeNote(daw.model, item.voice, item.u0, start, end, mode);
      const sel = result.sel ? { voice: result.sel.voice, bar: result.sel.bar, k: result.sel.note } : daw.note;
      dawScore(result.model, sel, null, mode === "ripple" ? daw.map : undefined);
      if ($("daw-msg").textContent) return;
      if (mode === "overlap") dawMsg("Nota Enstrüman sesine geçti ve üstüne geldiği notayla birlikte çalıyor.");
      else if (mode === "ripple" && at + 1 < notes.length) dawMsg(`Devamındaki ${sung ? "notalar ve sözler de" : "notalar da"} ${start < item.u0 || end > item.u1 ? "ileri" : "geri"} kaydı.`);
    } catch (error) { renderDaw(); dawMsg(error.message); }
  };
  if (sung) { apply("ripple"); return; }
  if (!clash && at + 1 >= notes.length) { apply("plain"); return; }
  askDaw(item, end > item.u1 || start < item.u0 ? "Devamındaki notalar da ileri ötelensin mi?" : "Devamındaki notalar da geri çekilsin mi?", [
    { label: "Evet, ötele", key: "Enter", run: () => apply("ripple") },
    clash
      ? { label: "Hayır, üst üste çalsın", key: "Escape", run: () => apply("overlap") }
      : { label: "Hayır, yerinde kalsın", key: "Escape", run: () => apply("plain") },
  ]);
}

// A small question next to a note; the choice's key (Enter, Escape) answers it too.
function askDaw(item, text, choices) {
  closeAskDaw();
  const box = el("div", "daw-ask");
  box.append(el("div", "daw-ask-text", null, text));
  const row = el("div", "daw-ask-row"), touch = matchMedia("(pointer: coarse)").matches;
  for (const choice of choices) {
    const button = el("button", "btn small" + (choice.key === "Enter" ? " primary" : " ghost"), null, choice.label + (touch ? "" : ` (${choice.key === "Enter" ? "↵" : "Esc"})`));
    button.type = "button";
    button.onclick = () => { closeAskDaw(); choice.run(); };
    row.append(button);
  }
  const cancel = Icons.set(el("button", "icon-btn daw-ask-x"), "x");
  cancel.type = "button";
  cancel.title = "Vazgeç";
  cancel.onclick = () => { closeAskDaw(); renderDaw(); dawMsg(""); };
  box.append(row, cancel);
  daw.rollGeom.el.append(box);
  // By the note, but all of it in view.
  const scroll = $("daw-scroll"), right = scroll.scrollLeft + scroll.clientWidth - box.offsetWidth - 8;
  box.style.left = Math.max(scroll.scrollLeft + DAW_LEFT + 4, Math.min(right, dawX(item.t0))) + "px";
  daw.ask = choices;
  box.querySelector(".btn.primary").focus({ preventScroll: true });
}
function closeAskDaw() {
  daw.ask = null;
  for (const box of document.querySelectorAll(".daw-ask")) box.remove();
}

// Unit position under the pointer (fractional).
function unitAt(clientX) {
  return unitOfTime(Math.min(daw.tl.duration - 1e-6, timeAt(clientX)));
}
function unitOfTime(t) {
  const bar = daw.tl.bars[barAt(Math.max(0, t))];
  return bar.u0 + Math.max(0, Math.min(1, (t - bar.t0) / (bar.t1 - bar.t0))) * (bar.u1 - bar.u0);
}

// Dragging a note's edge (right: its end, left: its start): the length follows the pointer in
// steps, over other notes too; applied on release.
function dragNoteEdge(event, box, left) {
  const item = daw.tl[box.dataset.voice].find((n) => n.bar === Number(box.dataset.bar) && n.k === Number(box.dataset.k));
  if (!item || scoreLocked()) return;
  closeAskDaw();
  const step = stepUnits();
  const perUnit = (item.t1 - item.t0) / (item.u1 - item.u0);
  const least = Math.min(step, item.u1 - item.u0);
  let start = item.u0, end = item.u1;
  box.classList.add("resizing");
  const move = (e) => {
    const u = unitAt(e.clientX);
    if (left) start = Math.max(0, Math.min(item.u1 - least, item.u1 - Math.round((item.u1 - u) / step) * step));
    else end = Math.min(daw.tl.bars[daw.tl.bars.length - 1].u1 + 64 * step, item.u0 + Math.max(least, Math.round((u - item.u0) / step) * step));
    box.style.left = dawX(start * perUnit) + "px";
    box.style.width = Math.max(3, (end - start) * perUnit * daw.pps - 1) + "px";
    dawMsg(`Süre: ${durationText(end - start)}`);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (start === item.u0 && end === item.u1) { box.classList.remove("resizing"); renderDaw(); dawMsg(""); return; }
    daw.note = { voice: item.voice, bar: item.bar, k: item.k };
    resizeDawNote(item, start, end);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// A note dragged to start at `to` with the pitch `midi`. When notes come after it, the editor asks if
// they move along (closing or opening the gap before it) or stay; the syllables keep their notes
// either way. `hi`: the latest it can start with the next note staying.
function moveDawNote(item, to, midi, hi) {
  const notes = daw.tl[item.voice], after = notes.slice(notes.indexOf(item) + 1);
  const apply = (along) => {
    try {
      const at = along ? to : Math.min(to, hi);
      let { model } = daw, from = item.u0;
      if (along) { model = ScoreModel.shiftFrom(model, item.voice, from, at - from).model; from = at; }
      const result = ScoreModel.moveNote(model, item.voice, from, at, midi);
      dawScore(result.model, { voice: item.voice, bar: result.sel.bar, k: result.sel.note }, null, daw.map);
      if (along && !$("daw-msg").textContent) dawMsg(`Sonraki ${after.length} nota da ${after.some((n) => item.voice === "vocal" && isSungNote(n.number)) ? "sözleriyle birlikte " : ""}${to > item.u0 ? "ileri" : "geri"} kaydı.`);
    } catch (error) { renderDaw(); dawMsg(error.message); }
  };
  if (to === item.u0 || !after.length) { apply(false); return; }
  if (daw.ripple) { apply(true); return; }   // "Devamıyla" is the answer already
  askDaw(item, "Sonraki notalar da birlikte taşınsın mı?", [
    { label: "Evet, taşı", key: "Enter", run: () => apply(true) },
    { label: "Hayır, yalnız bu nota", key: "Escape", run: () => (hi === item.u0 && to > hi && midi === item.midi ? (renderDaw(), dawMsg("Sağında yer yok; nota yerinde kaldı.")) : apply(false)) },
  ]);
}

// The picked note and everything after it in its voice, `by` units on (or back).
function shiftDawFrom(item, by) {
  if (scoreLocked()) return;
  try {
    const result = ScoreModel.shiftFrom(daw.model, item.voice, item.u0, by);
    const count = daw.tl[item.voice].length - daw.tl[item.voice].indexOf(item);
    applyMoveOn(result, item.voice, `${count} nota${item.voice === "vocal" ? " sözleriyle birlikte" : ""} ${durationText(Math.abs(by))} ${by > 0 ? "ileri" : "geri"} ötelendi.`);
  } catch (error) { dawMsg(error.message); }
}

// A new note, one step long at the same pitch, in front of the picked note; it and the rest move on.
function insertDawBefore(item) {
  if (scoreLocked()) return;
  const step = stepUnits();
  try {
    const result = ScoreModel.insertBefore(daw.model, item.voice, item.u0, step, item.midi);
    dawScore(result.model, { voice: item.voice, bar: result.sel.bar, k: result.sel.note }, null, item.voice === "vocal" ? mapAfterInsert(item.number) : daw.map);
    playPitch(item.midi);
    if (!$("daw-msg").textContent) dawMsg("Araya yeni nota eklendi, devamı ötelendi; ↑/↓ ile perdesini, uçlarından süresini ayarla.");
  } catch (error) { dawMsg(error.message); }
}

// Dragging a note by its body: left/right on the step grid, up/down by semitones; it stays between
// its neighbours, so the notes keep their order and their syllables. Dropped at another time, the
// editor asks whether what comes after moves along (moveDawNote); pulled sideways over the next note
// it can only do that. With Shift everything after it comes along at once (left/right only). A click
// without a drag picks it.
function dragNote(event, box, item) {
  const x0 = event.clientX, y0 = event.clientY, along = event.shiftKey;
  const notes = daw.tl[item.voice], at = notes.indexOf(item);
  const lo = at > 0 ? notes[at - 1].u1 : 0;
  const hi = along ? Infinity : (at + 1 < notes.length ? notes[at + 1].u0 : daw.tl.bars[daw.tl.bars.length - 1].u1) - (item.u1 - item.u0);
  const step = stepUnits();
  const { row } = daw.rollGeom;
  const boxes = along ? notes.slice(at).map((n) => daw.rollGeom.el.querySelector(`.daw-note[data-voice="${n.voice}"][data-bar="${n.bar}"][data-k="${n.k}"], .daw-ins[data-voice="${n.voice}"][data-bar="${n.bar}"][data-k="${n.k}"]`)).filter(Boolean) : [box];
  let moved = false, to = item.u0, midi = item.midi;
  const move = (e) => {
    if (!moved && Math.abs(e.clientX - x0) + Math.abs(e.clientY - y0) < 4) return;
    if (!moved && scoreLocked()) { window.removeEventListener("pointermove", move); return; }
    moved = true;
    closeAskDaw();
    const du = (e.clientX - x0) / daw.pps / daw.tl.perUnit;
    // On the grid, or right against a neighbour: a gap smaller than a step closes too.
    const over = !along && at + 1 < notes.length && Math.abs(e.clientX - x0) > 2 * Math.abs(e.clientY - y0);
    const want = item.u0 + du, most = over ? Infinity : hi;
    to = [item.u0 + Math.round(du / step) * step, lo, hi].map((u) => Math.max(lo, Math.min(most, u)))
      .reduce((best, u) => (Math.abs(u - want) < Math.abs(best - want) ? u : best));
    if (!along) {
      const pitch = Math.max(36, Math.min(96, item.midi - Math.round((e.clientY - y0) / row)));
      if (pitch !== midi) playPitch(pitch);
      midi = pitch;
    }
    for (const b of boxes) {
      b.classList.add("resizing");
      b.style.transform = `translate(${(to - item.u0) * daw.tl.perUnit * daw.pps}px, ${(item.midi - midi) * row}px)`;
    }
    dawMsg(along ? `Devamıyla birlikte ${to >= item.u0 ? "ileri" : "geri"} ${durationText(Math.abs(to - item.u0)) || "0"} · ${notes.length - at} nota`
      : `${fmtTime(to * daw.tl.perUnit)} · ${midiText(midi)}`);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!moved) { pickDawNote(item); return; }
    if (to === item.u0 && midi === item.midi) { renderDaw(); dawMsg(""); return; }
    if (along) { shiftDawFrom(item, to - item.u0); return; }
    moveDawNote(item, to, midi, hi);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// Double click on an empty place of the melody lane: a new note there (Alt: in the instrument),
// at the pitch under the pointer, one step long, on the step grid.
function placeDawNote(event) {
  if (scoreLocked()) return;
  const voice = event.altKey ? "ins" : "vocal";
  const step = Number($("daw-step").value) || 1;
  const raw = unitAt(event.clientX);
  const bar = daw.tl.bars[barAt(timeAt(event.clientX))];
  const u = bar.u0 + Math.floor((raw - bar.u0) / step) * step;
  const rest = daw.tl.rests[voice].find((x) => x.u0 <= u && u < x.u1);
  if (!rest) { dawMsg(voice === "vocal" ? "Burada vokal notası var; boş bir yere çift tıkla (Alt+çift tık: enstrüman notası)." : "Burada enstrüman notası var."); return; }
  const { el: lane, top, row } = daw.rollGeom;
  const midi = Math.max(36, Math.min(96, top - Math.floor((event.clientY - lane.getBoundingClientRect().top) / row)));
  try {
    const result = ScoreModel.editNote(daw.model, voice, { bar: rest.bar, note: rest.k }, "place", { offset: u - rest.u0, dur: step, midi });
    dawScore(result.model, { voice, bar: result.sel.bar, k: result.sel.note }, null);
    playPitch(midi);
    if (!$("daw-msg").textContent) dawMsg(`${voice === "vocal" ? "Vokal" : "Enstrüman"} notası eklendi; sağ ucunu çekerek uzat, ↑/↓ ile perdesini değiştir.`);
  } catch (error) { dawMsg(error.message); }
}

// The next or previous note of the picked note's voice.
function stepDawNote(direction) {
  const pick = daw.note;
  const here = [...daw.tl[pick.voice], ...daw.tl.rests[pick.voice]].find((x) => x.bar === pick.bar && x.k === pick.k);
  const items = daw.tl[pick.voice].filter((x) => (direction > 0 ? x.u0 > here.u0 : x.u0 < here.u0));
  const next = direction > 0 ? items[0] : items[items.length - 1];
  if (!next) return;
  pickDawNote(next);
}

function pickDawNote(item) {
  if (daw.walk && item.voice === "vocal" && item.midi != null) { walkTo({ ...daw.walk, n: item.number }); return; }
  daw.walk = null;
  daw.note = { voice: item.voice, bar: item.bar, k: item.k };
  daw.sel.clear();
  daw.marked.clear();
  daw.tray = null;
  daw.bars = null;
  dawMsg("");
  dawSeek(item.t0);
  renderDaw();
  scrollDawTo(item.t0);
  const note = dawPicked();
  if (note && !note.rest && !daw.playing) playPitch(note.midi);
}

function scrollDawTo(t) {
  const scroll = $("daw-scroll"), x = dawX(t);
  if (x < scroll.scrollLeft + DAW_LEFT + 20 || x > scroll.scrollLeft + scroll.clientWidth - 90) scroll.scrollLeft = x - DAW_LEFT - Math.max(60, scroll.clientWidth * 0.3);
  // Up and down too, when the melody is taller than the view.
  const box = daw.els.lanes.querySelector(".picked, .daw-note.selected");
  if (!box || scroll.scrollHeight <= scroll.clientHeight + 4) return;
  const a = box.getBoundingClientRect(), v = scroll.getBoundingClientRect();
  if (a.top < v.top + 40 || a.bottom > v.bottom - 60) scroll.scrollTop += (a.top + a.bottom - v.top - v.bottom) / 2;
}

function flowMessage(out) {
  const parts = [];
  if (out.pushed) parts.push(`${out.pushed} hece kaydırıldı`);
  if (out.shared) parts.push(`cümlenin ucunda ${out.shared} hece aynı notayı paylaşıyor`);
  if (out.lost) parts.push(`${out.lost} hece notaların dışına taştı (aşağıda sarı; geri alabilirsin)`);
  return parts.join(" · ");
}

// One note left or right, keeping the selection's shape; the syllables in the way are pushed along
// inside their own phrase.
function moveDawSelection(delta) {
  if (!daw.sel.size) return;
  const first = Math.min(...daw.sel);
  const from = Align.range(first, Math.max(...daw.sel)).map((g) => daw.map[g]).find((n) => n != null);
  if (from == null) { dawMsg("Seçili heceler notada değil; sürükleyip bir notaya bırak."); return; }
  const lead = daw.map[first] != null ? daw.map[first] : from;
  let out = Placing.move(daw.map, [...daw.sel], lead + delta, dawCount(), phraseZones(), true);
  // "All from here on" with no room left at the end: only what is in the way moves.
  if (typeof out === "string" && delta > 0 && daw.selMode === "rest") {
    const word = Placing.move(daw.map, Align.wordOf(daw.sylls, first), lead + delta, dawCount(), phraseZones(), true);
    if (typeof word !== "string") out = word;
  }
  if (typeof out === "string") { dawMsg(out); return; }
  dawChange({ map: out.map, lyrics: daw.lyrics });
  dawMsg(flowMessage(out));
}

// A small text field over `anchor`; `run` gets what was typed when it changed.
function askText(anchor, value, run) {
  const input = el("input", "daw-edit");
  input.value = value;
  const box = anchor.getBoundingClientRect(), host = $("daw").getBoundingClientRect();
  const width = Math.max(110, box.width + 30);
  Object.assign(input.style, { left: Math.max(4, Math.min(box.left - host.left, host.width - width - 4)) + "px", top: box.top - host.top + "px", width: width + "px" });
  $("daw").append(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    input.remove();
    const text = input.value.trim();
    if (!keep || text === value) return;
    if (text && ![...text].some((ch) => /\p{L}/u.test(ch))) { dawMsg("En az bir harf olmalı (silmek için boş bırak)."); return; }
    run(text);
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    if (event.key === "Escape") { event.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
}

function editDawSyllable(g, anchor) {
  askText(anchor, daw.sylls[g].text, (text) => {
    daw.sel.clear();
    if (daw.tray === g) daw.tray = null;
    dawChange(LyricsLayout.editSyllable(daw.lyrics, daw.map, g, text, dawCount()));
    dawMsg(text ? "Harfler düzeltildi." : "Hece silindi.");
  });
}

function deleteDawSelection() {
  if (!daw.sel.size) return;
  let next = { map: daw.map, lyrics: daw.lyrics };
  for (const g of [...daw.sel].sort((a, b) => b - a)) next = LyricsLayout.editSyllable(next.lyrics, next.map, g, "", dawCount());
  daw.sel.clear();
  dawChange(next);
  dawMsg("Seçili heceler sözden silindi (geri alınabilir).");
}

// What a click on syllable g selects: the syllable, its word, its line or everything from its word on
// (Alt: the syllable alone; the word when single syllables are being taken).
function clickUnit(g, event) {
  const mode = !(event && event.altKey) ? daw.selMode : daw.selMode === "syllable" ? "word" : "syllable";
  if (mode === "syllable") return [g];
  const word = Align.wordOf(daw.sylls, g);
  if (mode === "rest") return Align.range(word[0], daw.sylls.length - 1);
  if (mode === "line") return Align.lyricLines(daw.lyrics).lines.find((line) => line.gs.includes(g)).gs;
  return word;
}

function selectDaw(g, event, unit = clickUnit(g, event)) {
  daw.walk = null;
  daw.tray = null;
  daw.marked.clear();
  daw.note = null;
  daw.bars = null;
  if (event.shiftKey && daw.anchor != null) {
    const [a, b] = [Math.min(daw.anchor, ...unit), Math.max(daw.anchor, ...unit)];
    daw.sel = new Set(Align.range(a, b));
  } else if (event.metaKey || event.ctrlKey) {
    const on = unit.every((x) => daw.sel.has(x));
    for (const x of unit) if (on) daw.sel.delete(x); else daw.sel.add(x);
    daw.anchor = unit.includes(g) ? g : unit[0];
  } else {
    if (!daw.sel.has(g) || !unit.every((x) => daw.sel.has(x))) daw.sel = new Set(unit);
    daw.anchor = unit.includes(g) ? g : unit[0];
  }
}

// The vocal note whose middle is nearest to time t.
function nearestNote(t) {
  let best = 0, gap = Infinity;
  for (const note of daw.tl.vocal) {
    const d = Math.abs((note.t0 + note.t1) / 2 - t);
    if (d < gap) { gap = d; best = note.number; }
  }
  return best;
}

const barAt = (t) => Math.max(0, daw.tl.bars.findIndex((bar) => t < bar.t1) < 0 ? daw.tl.bars.length - 1 : daw.tl.bars.findIndex((bar) => t < bar.t1));
const timeAt = (clientX) => {
  const scroll = $("daw-scroll");
  return (clientX - scroll.getBoundingClientRect().left + scroll.scrollLeft - DAW_LEFT) / daw.pps;
};

// Dragging the selection: the grabbed syllable follows the pointer to the nearest note and the span
// is laid out from there. `grab` is the grabbed syllable (or the span's first one).
function dragSelection(event, grab, { fromPanel = false } = {}) {
  const base = daw.map, startX = event.clientX, startY = event.clientY;
  const span = Align.range(Math.min(...daw.sel), Math.max(...daw.sel));
  let last = null, moved = false, ghost = null, inside = !fromPanel;
  const scroll = $("daw-scroll");
  const overTimeline = (e) => {
    const box = scroll.getBoundingClientRect();
    return e.clientX > box.left + DAW_LEFT && e.clientX < box.right && e.clientY > box.top && e.clientY < box.bottom;
  };
  const move = (e) => {
    if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < 4) return;
    moved = true;
    if (fromPanel) {
      if (!ghost) {
        ghost = el("div", "dw-ghost", null, span.slice(0, 12).map((g) => daw.sylls[g].text + (daw.sylls[g].joined ? "" : " ")).join("").trim() + (span.length > 12 ? "…" : ""));
        document.body.append(ghost);
        $("daw").append(ghost);
      }
      ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 8}px)`;
      if (!overTimeline(e)) { if (last) { daw.map = base; last = null; renderDaw(); } return; }
    }
    const keep = e.altKey;
    const target = nearestNote(timeAt(e.clientX));
    let start;
    if (keep && base[grab] != null) {
      const anchor = span.map((g) => base[g]).find((n) => n != null);
      start = target - (base[grab] - anchor);
    } else start = target - (grab - span[0]);
    const key = `${start}:${keep}`;
    if (key === last) return;
    const out = Align.flow(base, span, start, dawCount(), keep);
    if (typeof out === "string") { dawMsg(out); return; }
    last = key;
    daw.map = out.map;
    dawMsg(flowMessage(out));
    renderDaw();
    // Follow the pointer near the edges (once it has been inside: coming from the lyrics panel
    // it crosses the right edge first).
    const box = scroll.getBoundingClientRect();
    if (e.clientX < box.right - 60) inside = true;
    if (!inside) return;
    if (e.clientX > box.right - 40) scroll.scrollLeft += 20;
    else if (e.clientX < box.left + DAW_LEFT + 30) scroll.scrollLeft -= 20;
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (ghost) ghost.remove();
    if (last && daw.map !== base) {
      daw.history.push({ ...dawSnapshot(), map: base });
      daw.layoutDirty = true;
      renderDawBar();
      renderDawTray();
    } else if (fromPanel && moved) {
      daw.map = base;
      dawMsg("Bırakmak için zaman çizgisinin üzerine getir.");
      renderDaw();
    }
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// Rubber band from an empty place: selects the syllables whose notes it crosses.
function marquee(event) {
  const x0 = event.clientX;
  const t0 = timeAt(x0);
  const before = event.shiftKey || event.metaKey || event.ctrlKey ? new Set(daw.sel) : new Set();
  const box = el("div", "daw-marquee");
  const lanes = daw.els.lanes;
  let moved = false;
  const move = (e) => {
    if (!moved && Math.abs(e.clientX - x0) < 4) return;
    if (!moved) { lanes.append(box); moved = true; Object.assign(daw, { tray: null, note: null, bars: null }); daw.marked.clear(); }
    const t1 = timeAt(e.clientX);
    const [a, b] = [Math.min(t0, t1), Math.max(t0, t1)];
    Object.assign(box.style, { left: dawX(a) + "px", width: (b - a) * daw.pps + "px" });
    daw.sel = new Set(before);
    daw.map.forEach((n, g) => { if (n != null && daw.tl.vocal[n].t1 > a && daw.tl.vocal[n].t0 < b) daw.sel.add(g); });
    refreshDawSelection();
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    box.remove();
    if (moved) { daw.anchor = daw.sel.size ? Math.min(...daw.sel) : null; renderDaw(); return; }
    if (daw.sel.size || daw.marked.size || daw.tray != null || daw.note || daw.bars) {
      Object.assign(daw, { tray: null, note: null, bars: null });
      daw.sel.clear();
      daw.marked.clear();
      renderDaw();
    }
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// ---- several notes at once: a rubber band in the melody lane picks notes (sung or not, both
// voices); they are deleted, cut or copied, and pasted where the playhead is, the first note on it,
// everything from there on moving on to make room.

const noteKey = (item) => `${item.voice}:${item.u0}`;
let dawClip = null;   // stays when another song is opened, to paste there

function marqueeNotes(event) {
  const roll = daw.rollGeom.el;
  const at = (e) => { const r = roll.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const p0 = at(event);
  const before = event.shiftKey || event.metaKey || event.ctrlKey ? new Set(daw.marked) : new Set();
  const boxes = [...roll.querySelectorAll(".daw-note, .daw-ins")];
  const box = el("div", "daw-marquee daw-marquee-notes");
  const scroll = $("daw-scroll");
  let moved = false, last = event;
  const move = (e) => {
    last = e;
    const p = at(e);
    if (!moved && Math.abs(p.x - p0.x) + Math.abs(p.y - p0.y) < 4) return;
    if (!moved) {
      moved = true;
      roll.append(box);
      Object.assign(daw, { tray: null, note: null, bars: null });
      daw.sel.clear();
      closeAskDaw();
      refreshDawSelection();
      for (const b of roll.querySelectorAll(".picked")) b.classList.remove("picked");
    }
    const x0 = Math.max(DAW_LEFT, Math.min(p0.x, p.x)), x1 = Math.max(p0.x, p.x);
    const y0 = Math.max(0, Math.min(p0.y, p.y)), y1 = Math.min(roll.offsetHeight, Math.max(p0.y, p.y));
    Object.assign(box.style, { left: x0 + "px", width: x1 - x0 + "px", top: y0 + "px", height: y1 - y0 + "px" });
    daw.marked = new Set(before);
    for (const b of boxes) {
      if (b.offsetLeft < x1 && b.offsetLeft + b.offsetWidth > x0 && b.offsetTop < y1 && b.offsetTop + b.offsetHeight > y0) daw.marked.add(`${b.dataset.voice}:${b.dataset.u0}`);
    }
    for (const b of boxes) b.classList.toggle("marked", daw.marked.has(`${b.dataset.voice}:${b.dataset.u0}`));
    $("daw-info").textContent = `${daw.marked.size} nota seçili`;
  };
  // Near the edges the view follows the band.
  const follow = setInterval(() => {
    if (!moved) return;
    const r = scroll.getBoundingClientRect();
    const by = last.clientX > r.right - 30 ? 20 : last.clientX < r.left + DAW_LEFT + 20 ? -20 : 0;
    if (by) { scroll.scrollLeft += by; move(last); }
  }, 40);
  const up = () => {
    clearInterval(follow);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    box.remove();
    if (moved) { renderDaw(); return; }
    if (daw.sel.size || daw.marked.size || daw.tray != null || daw.note || daw.bars) {
      Object.assign(daw, { tray: null, note: null, bars: null });
      daw.sel.clear();
      daw.marked.clear();
      renderDaw();
    }
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// The picked notes by voice ({ vocal: [u0], ins: [u0] }): the rubber band's, else the one clicked.
function markedPick() {
  const pick = { vocal: [], ins: [] };
  for (const key of daw.marked) { const [voice, u0] = key.split(":"); pick[voice].push(Number(u0)); }
  if (!daw.marked.size && daw.note) {
    const item = daw.tl[daw.note.voice].find((n) => n.bar === daw.note.bar && n.k === daw.note.k);
    if (item) pick[item.voice].push(item.u0);
  }
  return pick;
}

// The syllables on the picked vocal notes, for pasting them with the notes: { text, notes } with
// the note of every syllable as its place among the clip's vocal notes. Whole stretches of the
// lyrics keep their line breaks and section tags.
function clipLyrics(pick) {
  const vocal = daw.tl.vocal.filter((n) => pick.vocal.includes(n.u0)).map((n) => n.number);
  const gs = daw.map.map((m, g) => (m != null && vocal.includes(m) ? g : -1)).filter((g) => g >= 0);
  if (!gs.length) return null;
  const sylls = daw.sylls, last = gs[gs.length - 1];
  const text = last - gs[0] + 1 === gs.length
    ? daw.lyrics.slice(sylls[gs[0]].from, sylls[last].to)
    : gs.map((g, k) => sylls[g].text + (sylls[g].joined && gs[k + 1] === g + 1 ? "" : " ")).join("");
  return { text: text.trim(), notes: gs.map((g) => vocal.indexOf(daw.map[g])) };
}

function makeClip(pick) {
  const clip = ScoreModel.clipNotes(daw.model, pick);
  if (clip) clip.lyrics = clipLyrics(pick);
  return clip;
}

function copyDawNotes() {
  const clip = makeClip(markedPick());
  if (!clip) return false;
  dawClip = clip;
  const count = clip.vocal.length + clip.ins.length;
  dawMsg(`${count} nota${clip.lyrics ? " (sözleriyle)" : ""} kopyalandı. Sarı çizgiyi yapıştıracağın yere çek, ⌘V (ya da sağ tık → Yapıştır).`);
  return true;
}

// Delete (or cut): rests take the notes' places, nothing else moves. Words outlive an extra note: when
// something of the phrase is left, its syllables go on the notes around (Placing.dropNotes). A phrase
// deleted whole, and everything cut, takes its syllables out of the lyrics (a cut keeps them to paste).
function deleteDawNotes(cut) {
  const pick = markedPick();
  const count = pick.vocal.length + pick.ins.length;
  if (!count || scoreLocked()) return;
  try {
    if (cut) dawClip = makeClip(pick);
    const model = ScoreModel.removeNotes(ScoreModel.removeNotes(daw.model, "vocal", pick.vocal), "ins", pick.ins);
    const gone = daw.tl.vocal.filter((n) => pick.vocal.includes(n.u0)).map((n) => n.number);
    const zones = Align.phrases(daw.tl).map((p) => ({ lo: p.notes[0], hi: p.notes[p.notes.length - 1], notes: p.notes, whole: p.notes.every((n) => gone.includes(n)) }));
    const leaves = (n) => cut || zones.some((z) => z.whole && z.notes.includes(n));
    const words = daw.map.map((m, g) => (m != null && gone.includes(m) && leaves(m) ? g : -1)).filter((g) => g >= 0);
    // The notes out one by one from the last; the phrases shrink with them.
    let layout = { map: daw.map.map((m, g) => (words.includes(g) ? null : m)), melisma: daw.melisma }, left = dawCount(), shared = 0, moved = 0;
    for (const n of [...gone].reverse()) {
      left--;
      const zone = zones.find((z) => z.lo <= n && n <= z.hi);
      zone.hi--;
      for (const z of zones) if (z.lo > n) { z.lo--; z.hi--; }
      const out = Placing.dropNotes(layout, n, 1, left, zone.hi >= zone.lo ? [zone.lo, zone.hi] : null, false);
      layout = { map: out.map, melisma: out.melisma };
      shared += out.shared;
      moved += out.moved;
    }
    let next = { lyrics: daw.lyrics, map: layout.map };
    for (const g of [...words].reverse()) next = LyricsLayout.editSyllable(next.lyrics, next.map, g, "", left);
    // Lines left with nothing on them go, and the spaces left where the syllables were.
    const lyrics = words.length
      ? next.lyrics.replace(/^[ \t]+$\n?/gm, "").replace(/^[ \t]+|[ \t]+$/gm, "").replace(/(\S)[ \t]{2,}(?=\S)/g, "$1 ")
      : daw.lyrics;
    const from = Math.min(...pick.vocal, ...pick.ins), voice = pick.vocal.length ? "vocal" : "ins";
    daw.marked.clear();
    daw.multi = false;
    dawScore(model, null, null, next.map, lyrics, layout.melisma);
    // The next note is picked, to go on correcting from there.
    const after = !cut && (daw.tl[voice].find((n) => n.u0 >= from) || daw.tl[voice][daw.tl[voice].length - 1]);
    if (after) { daw.note = { voice, bar: after.bar, k: after.k }; dawSeek(after.t0); renderDaw(); }
    const kept = moved + shared;
    dawMsg(`${count > 1 ? `${count} nota` : "Nota"}${words.length ? ` ve üzerindeki ${words.length} hece` : ""} ${cut ? "kesildi; sarı çizgiyi yapıştıracağın yere çek, ⌘V" : "silindi"}${kept ? `; ${kept === 1 ? "hecesi" : `${kept} hece`} ${shared ? "yandaki notaya geçti" : "sonraki notaya geçti"}` : ""}.`);
  } catch (error) { dawMsg(error.message); }
}

// A length as whole bars when it is one ("2 ölçü"), else as a note value.
function spanText(units) {
  const bar = daw.tl.bars[0] && daw.tl.bars[0].units;
  if (!bar || units < bar) return durationText(units);
  const rest = units % bar;
  return `${Math.floor(units / bar)} ölçü${rest ? " + " + durationText(rest) : ""}`;
}

// Paste where the playhead is. When the clip carries syllables the editor asks whether they come
// along; without them the notes go in with no syllables.
function pasteDawNotes() {
  if (!dawClip) { dawMsg("Yapıştırılacak nota yok: önce melodide boş yerden sürükleyerek notaları seç, ⌘C ya da ⌘X."); return; }
  if (scoreLocked()) return;
  const step = stepUnits();
  const bar = daw.tl.bars[barAt(daw.pos)];
  let u = unitOfTime(daw.pos);
  // On a note start the playhead was snapped to; elsewhere on the step grid.
  const start = [...daw.tl.vocal, ...daw.tl.ins].find((n) => Math.abs(n.u0 - u) < 1e-6);
  u = start ? start.u0 : Math.min(bar.u1, bar.u0 + Math.round((u - bar.u0) / step) * step);
  const clip = dawClip;
  if (!clip.lyrics) { pasteClip(clip, u, false); return; }
  const words = clip.lyrics.text.length > 40 ? clip.lyrics.text.slice(0, 40).trim() + "…" : clip.lyrics.text;
  askDaw({ t0: u * daw.tl.perUnit }, `Kopyalanan notaların sözleri de var («${words.replace(/\s+/g, " ")}»). Sözleriyle birlikte yapıştırayım mı?`, [
    { label: "Evet, sözleriyle", key: "Enter", run: () => pasteClip(clip, u, true) },
    { label: "Hayır, sözsüz", key: "Escape", run: () => pasteClip(clip, u, false) },
  ]);
}

function pasteClip(clip, u, withLyrics) {
  try {
    const result = ScoreModel.pasteNotes(daw.model, u, clip);
    const after = daw.tl.vocal.find((n) => n.u0 >= result.at);
    const from = after ? after.number : daw.tl.vocal.length, added = clip.vocal.length;
    let next = { lyrics: daw.lyrics, map: daw.map.map((m) => (m == null || m < from ? m : m + added)) };
    if (withLyrics) next = LyricsLayout.insertSyllables(next.lyrics, next.map, clip.lyrics.text, clip.lyrics.notes.map((k) => from + k));
    Object.assign(daw, { note: null, tray: null, bars: null });
    daw.sel.clear();
    daw.marked = new Set(["vocal", "ins"].flatMap((voice) => clip[voice].map((c) => `${voice}:${result.at + c.off}`)));
    dawScore(result.model, null, null, next.map, next.lyrics);
    // The playhead goes to the end of what was pasted: ⌘V again puts the next copy after it.
    dawSeek((result.at + clip.length) * daw.tl.perUnit);
    const count = clip.vocal.length + clip.ins.length;
    if (!$("daw-msg").textContent) {
      dawMsg(`${count} nota${withLyrics ? " sözleriyle" : clip.lyrics ? " sözsüz" : ""} yapıştırıldı; devamındaki notalar${added && after ? " ve sözleri" : ""} ${spanText(clip.length)} ileri ötelendi.`);
    }
  } catch (error) { dawMsg(error.message); }
}

// The picked notes moved `by` units and `semitones` up; they overwrite what they land on. The
// syllables go with their notes (by the unit they start on), those on overwritten notes go to the list.
function moveMarked(by, semitones) {
  const pick = markedPick();
  if (!(pick.vocal.length + pick.ins.length) || (!by && !semitones) || scoreLocked()) return;
  try {
    const { model, overwritten } = ScoreModel.moveNotes(daw.model, pick, by, semitones);
    const tl = Timeline.fromModel(model);
    const at = Timeline.onsets(daw.tl, daw.map).map((u) => (u != null && pick.vocal.includes(u) ? u + by : u));
    daw.marked = new Set(["vocal", "ins"].flatMap((voice) => pick[voice].map((u) => `${voice}:${u + by}`)));
    Object.assign(daw, { note: null, tray: null, bars: null });
    dawScore(model, null, null, Timeline.mapFromOnsets(tl, at));
    if (semitones) {
      const top = daw.tl.vocal.concat(daw.tl.ins).find((n) => daw.marked.has(noteKey(n)));
      if (top && !daw.playing) playPitch(top.midi);
    }
    const said = $("daw-msg").textContent;
    dawMsg([by ? `${by > 0 ? "İleri" : "Geri"} ${durationText(Math.abs(by))}` : `${semitones > 0 ? "+" : ""}${semitones} yarım ses`,
      overwritten ? `${overwritten} notanın üstüne yazıldı` : "", said].filter(Boolean).join(" · "));
  } catch (error) { dawMsg(error.message); }
}

// Dragging picked notes by one of them: left/right only, unit by unit (the finest grid).
function dragMarked(event, item) {
  const x0 = event.clientX;
  const boxes = [...daw.rollGeom.el.querySelectorAll(".daw-note.marked, .daw-ins.marked")];
  const pick = markedPick();
  const first = Math.min(...pick.vocal, ...pick.ins);
  let moved = false, by = 0;
  const move = (e) => {
    if (!moved && Math.abs(e.clientX - x0) < 4) return;
    moved = true;
    closeAskDaw();
    by = Math.max(-first, Math.round((e.clientX - x0) / daw.pps / daw.tl.perUnit));
    for (const b of boxes) { b.classList.add("resizing"); b.style.transform = `translateX(${by * daw.tl.perUnit * daw.pps}px)`; }
    dawMsg(`${by >= 0 ? "İleri" : "Geri"} ${durationText(Math.abs(by)) || "0"} · ${boxes.length} nota`);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!moved) { pickDawNote(item); return; }
    if (!by) { renderDaw(); dawMsg(""); return; }
    moveMarked(by, 0);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// The bars the picked notes are in: [from, to].
function markedBars() {
  const pick = markedPick();
  const items = ["vocal", "ins"].flatMap((voice) => daw.tl[voice].filter((n) => pick[voice].includes(n.u0)));
  if (!items.length) return null;
  const u0 = Math.min(...items.map((n) => n.u0)), u1 = Math.max(...items.map((n) => n.u1));
  const bars = daw.tl.bars;
  let from = bars.findIndex((b) => u0 < b.u1), to = bars.findIndex((b) => u1 <= b.u1);
  if (to < 0) to = bars.length - 1;
  // An edge bar the picked notes only touch (a note held over the bar line, a pickup) stays
  // with its own section; the section is the bars the picked notes mostly fill.
  const covered = (bar) => items.reduce((sum, n) => sum + Math.max(0, Math.min(n.u1, bar.u1) - Math.max(n.u0, bar.u0)), 0);
  const slight = (bar) => covered(bar) * 2 < bar.u1 - bar.u0;
  while (from < to && slight(bars[from])) from++;
  while (to > from && slight(bars[to])) to--;
  return [from, to];
}

// The picked notes' bars as one section of the score (intro, verse, chorus …). In an arrangement's
// score the syllables sung there become a lyric section of that name too; a source song's lyrics
// take their sections from the score anyway.
function assignDawSection(label) {
  const range = markedBars();
  if (!range || scoreLocked()) return;
  const [from, to] = range, { bars } = daw.tl;
  if (daw.ctx === "source") {
    try {
      dawScore(ScoreModel.setSection(daw.model, from, to, label), null);
      dawMsg(`${from === to ? `Ölçü ${from + 1}` : `Ölçü ${from + 1}–${to + 1}`} artık ${label}; burada söylenen sözler de bu bölümle gider (geri alınabilir).`);
    } catch (error) { dawMsg(error.message); }
    return;
  }
  const inside = (g) => daw.map[g] != null && daw.tl.vocal[daw.map[g]].u0 >= bars[from].u0 && daw.tl.vocal[daw.map[g]].u0 < bars[to].u1;
  const sung = daw.map.map((m, g) => (inside(g) ? g : -1)).filter((g) => g >= 0);
  // Only words sung wholly inside these bars change section: a word reaching over the edge,
  // and every syllable before or after, keeps the section it is in.
  const syls = LyricsLayout.allSyllables(daw.lyrics);
  let first = sung[0], last = sung[sung.length - 1];
  const wordStart = (g) => { while (g > 0 && syls[g - 1].joined) g--; return g; };
  const wordEnd = (g) => { while (g < syls.length - 1 && syls[g].joined) g++; return g; };
  const whole = (g) => { for (let k = wordStart(g); k <= wordEnd(g); k++) if (!inside(k)) return false; return true; };
  while (first <= last && !whole(first)) first = wordEnd(first) + 1;
  while (last >= first && !whole(last)) last = wordStart(last) - 1;
  const tag = Arrange.tagText(label);
  const retagged = sung.length && first <= last;
  const lyrics = retagged ? LyricsLayout.retag(daw.lyrics, first, last, tag) : null;
  try {
    dawScore(ScoreModel.setSection(daw.model, from, to, label), null, null, daw.map, lyrics);
    dawMsg(`${from === to ? `Ölçü ${from + 1}` : `Ölçü ${from + 1}–${to + 1}`} artık ${label}${retagged ? `; tamamı burada söylenen sözler de [${tag}] bölümü oldu` : ""} (geri alınabilir).`);
  } catch (error) { dawMsg(error.message); }
}

// The end of a syllable's melisma line dragged: it is sung over the notes up to the one under the
// pointer (never onto the next syllable's note). A double click leaves it to the arrangement.
function dragMelisma(event, g) {
  event.preventDefault();
  const n = daw.map[g];
  if (n == null) return;
  const next = daw.map.find((m, i) => i > g && m != null && m > n);
  const last = (next ?? daw.tl.vocal.length) - 1;
  const before = dawSnapshot();
  let changed = false;
  const move = (e) => {
    const t = timeAt(e.clientX);
    // A note is taken once the pointer is past its middle.
    let x = n;
    while (x < last && (daw.tl.vocal[x + 1].t0 + daw.tl.vocal[x + 1].t1) / 2 < t) x++;
    if (daw.melisma[g] === x - n) return;
    daw.melisma = daw.melisma.map((k, i) => (i === g ? x - n : k));
    changed = true;
    renderDaw();
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!changed) return;
    daw.history.push(before);
    daw.layoutDirty = true;
    const k = daw.melisma[g];
    dawMsg(`«${daw.sylls[g].text}» ${k + 1} notada söylenecek${k ? "" : " (yalnız kendi notasında)"}; sonraki hecesiz notaları enstrüman çalar.`);
    renderDawBar();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

$("daw-scroll").addEventListener("dblclick", (event) => {
  const grip = event.target.closest(".daw-melisma");
  if (!grip) return;
  const g = Number(grip.dataset.g);
  if (daw.melisma[g] == null) return;
  daw.history.push(dawSnapshot());
  daw.melisma = daw.melisma.map((k, i) => (i === g ? null : k));
  daw.layoutDirty = true;
  dawMsg(`«${daw.sylls[g].text}» kaç notada söyleneceği yine otomatik (geri alınabilir).`);
  renderDaw();
});

// Dragging the playhead (by the ruler or its grip): it sticks to note starts near the pointer.
function dragPlayhead(event) {
  const wasPlaying = daw.playing;
  if (wasPlaying) dawPause();
  const to = (e) => {
    const t = Math.max(0, Math.min(daw.tl.duration, timeAt(e.clientX)));
    let best = null;
    for (const n of [...daw.tl.vocal, ...daw.tl.ins]) if (Math.abs(n.t0 - t) * daw.pps < 8 && (!best || Math.abs(n.t0 - t) < Math.abs(best.t0 - t))) best = n;
    return best ? best.t0 : t;
  };
  dawSeek(to(event));
  const move = (e) => { dawSeek(to(e)); };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (wasPlaying) dawPlay();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// The empty bars after the song's last note (in either voice): how many there are.
function trailingBars() {
  const end = Math.max(0, ...[...daw.tl.vocal, ...daw.tl.ins].map((n) => n.u1));
  const keep = Math.max(1, daw.tl.bars.filter((b) => b.u0 < end).length);
  return daw.tl.bars.length - keep;
}

// The silence of both voices around unit u that "Boşluğu sil" takes out: { from, to } in units.
// When it holds whole bars only those go, so the music after it stays on its beats; a shorter
// silence goes whole. Null on a note, or after the last one (that is "Sondaki boşluğu sil").
function gapAt(u) {
  const notes = [...daw.tl.vocal, ...daw.tl.ins];
  if (notes.some((n) => n.u0 <= u && u < n.u1)) return null;
  const lo = Math.max(0, ...notes.filter((n) => n.u1 <= u).map((n) => n.u1));
  const after = notes.filter((n) => n.u0 > u);
  if (!after.length) return null;
  const hi = Math.min(...after.map((n) => n.u0));
  const whole = daw.tl.bars.filter((b) => b.u0 >= lo && b.u1 <= hi);
  return whole.length ? { from: whole[0].u0, to: whole[whole.length - 1].u1, bars: whole.length } : { from: lo, to: hi, bars: 0 };
}

// A gap taken out of the song (ScoreModel.removeSpan): what comes after it moves back, its
// syllables, chords and sections with it; track ranges follow their bars.
function deleteDawGap(gap) {
  if (scoreLocked()) return;
  const count = daw.model.bars.length, oldBars = daw.tl.bars;
  let result;
  try { result = ScoreModel.removeSpan(daw.model, gap.from, gap.to); } catch (error) { dawMsg(error.message); return; }
  try { dawScore(result.model, null, null, daw.map); } catch (error) { dawMsg(error.message); return; }
  const newCount = daw.model.bars.length;
  const gone = (b) => gap.from <= oldBars[b].u0 && oldBars[b].u1 <= gap.to;
  let moved = false;
  for (const track of daw.tracks) {
    if (!track.bars) continue;
    // A range lying wholly in the gap goes with it; the others follow their bars.
    const end = (z) => (z + 1 < count ? result.barMap[z + 1] - 1 : newCount - 1);
    const kept = track.bars.filter(([a, z]) => !Array.from({ length: z - a + 1 }, (_, i) => a + i).every(gone));
    const bars = toRanges(barSet(kept.map(([a, z]) => [result.barMap[a], Math.max(result.barMap[a], end(z))]), newCount));
    if (JSON.stringify(bars) !== JSON.stringify(track.bars)) { track.bars = bars; moved = true; }
  }
  if (moved) { daw.tracksDirty = true; renderDaw(); }
  const said = $("daw-msg").textContent;
  dawMsg(`${gap.bars ? `${gap.bars} boş ölçü` : `${spanText(gap.to - gap.from)} boşluk`} silindi; sonrası sola kaydı (geri alınabilir).${gap.bars ? "" : " Ölçü çizgisine göre yeri değişen notalar olabilir; gerekirse \"Notaları hizala\"."}${said ? " " + said : ""}`);
}

// Takes the empty bars at the end of the song out; the tracks end with the song.
function trimDawEnd() {
  const extra = trailingBars();
  if (!extra || scoreLocked()) return;
  const keep = daw.model.bars.length - extra;
  try {
    dawScore({ ...daw.model, bars: daw.model.bars.slice(0, keep) }, null, null, daw.map);
  } catch (error) { dawMsg(error.message); return; }
  let cut = false;
  for (const track of daw.tracks) {
    if (!track.bars) continue;
    const bars = track.bars.filter(([a]) => a < keep).map(([a, z]) => [a, Math.min(z, keep - 1)]);
    if (JSON.stringify(bars) !== JSON.stringify(track.bars)) { track.bars = bars; cut = true; }
  }
  if (cut) { daw.tracksDirty = true; renderDaw(); }
  dawMsg(`Sondaki ${extra} boş ölçü silindi; şarkı artık ${keep} ölçü (geri alınabilir).`);
}

// The whole score on the beat grid and in one meter (ScoreModel.tidy). Every vocal note stays, in
// order, so the syllables stay on theirs; track ranges follow their bars.
function tidyDaw() {
  if (scoreLocked()) return;
  const before = ScoreModel.gridCheck(daw.model);
  let result;
  try { result = ScoreModel.tidy(daw.model); } catch (error) { dawMsg(error.message); return; }
  if (!result.moved && !result.fixed) { dawMsg("Notalar zaten vuruşta ve tek ölçüde; değişecek bir şey yok."); return; }
  const count = daw.model.bars.length;
  try { dawScore(result.model, null, null, daw.map); } catch (error) { dawMsg(error.message); return; }
  const newCount = daw.model.bars.length;
  let moved = false;
  for (const track of daw.tracks) {
    if (!track.bars || !result.fixed) continue;
    const end = (z) => (z + 1 < count ? result.barMap[z + 1] - 1 : newCount - 1);
    const bars = track.bars.map(([a, z]) => [result.barMap[a] ?? newCount - 1, Math.max(result.barMap[a] ?? newCount - 1, end(z))]);
    if (JSON.stringify(bars) !== JSON.stringify(track.bars)) { track.bars = bars; moved = true; }
  }
  if (moved) { daw.tracksDirty = true; renderDaw(); }
  const after = ScoreModel.gridCheck(daw.model);
  const parts = [];
  if (result.moved) parts.push(`${result.moved} nota vuruşa oturtuldu (vuruş dışında başlayan vokal notası ${before.offGrid} → ${after.offGrid})`);
  if (result.fixed) parts.push(`${result.fixed} yerde farklı ölçü (ör. 2/4) kaldırıldı, araya sus eklendi ya da sus kısaltıldı`);
  dawMsg(`${parts.join("; ")}. Heceler notalarında kaldı. Dinleyip kontrol et; beğenmezsen "Geri al". Akorları melodiden önerdiysen, kaydettikten sonra "Melodiden öner"i yeniden çalıştır.`);
}

// The score as a MIDI file: Vocal (with its syllables as lyric events) and Ins, tempo, meter, key,
// chords and sections as markers.
function exportDawMidi() {
  let bytes;
  try { bytes = Midi.fromScore(daw.model, { syllables: LyricsLayout.allSyllables(daw.lyrics), map: daw.map }); }
  catch (error) { dawMsg(`MIDI yazılamadı: ${error.message}`); return; }
  // ASCII only: Chrome drops a download name with Turkish letters and saves it as "download".
  const ascii = { ı: "i", İ: "I", ş: "s", Ş: "S", ğ: "g", Ğ: "G", ü: "u", Ü: "U", ö: "o", Ö: "O", ç: "c", Ç: "C" };
  const name = ($("daw-title").textContent || "nota").trim().replace(/[ıİşŞğĞüÜöÖçÇ]/g, (c) => ascii[c]).normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "nota";
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([bytes], { type: "audio/midi" }));
  link.download = `${name}.mid`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  dawMsg(`MIDI indirildi: ${link.download} (Vocal ${daw.tl.vocal.length} nota, Ins ${daw.tl.ins.length} nota, ${daw.tl.bpm} BPM).`);
}

// A MIDI file's melody becomes the Vocal (Midi.intoScore); the syllables follow their notes by time.
function importDawMidi(bytes, fileName) {
  if (scoreLocked()) return;
  let out;
  try { out = Midi.intoScore(daw.abc, bytes); } catch (error) { dawMsg(`MIDI okunamadı: ${error.message}`); return; }
  const before = daw.tl.bpm;
  try { dawScore(ScoreModel.parse(out.abc), null, null); } catch (error) { dawMsg(error.message); return; }
  const how = out.mode === "beats"
    ? `vuruşlarıyla geldi${out.bpm !== before ? `; tempo ${before} → ${out.bpm} BPM oldu (dosyanınki)` : ""}`
    : `zamanıyla geldi ve notanın ${out.bpm} BPM vuruşuna oturtuldu${out.report && out.report.mode === "template" ? " (eski melodiyle hizalanarak)" : ""}`;
  dawMsg(`«${fileName}» dosyasının ${out.track ? `«${out.track}» izindeki ` : ""}${out.notes} notası Vocal'a yüklendi, ${how}${out.ins ? "; Ins izi de yüklendi" : ""}. Heceleri yeniden oturtmak için "Otomatik yerleştir"; beğenmezsen "Geri al".`);
}

function closeDawMenu() {
  for (const menu of document.querySelectorAll(".daw-menu")) menu.remove();
}

// Right click in the melody lane: cut, copy, paste, delete.
function openDawMenu(event) {
  closeDawMenu();
  const noteBox = event.target.closest(".daw-note, .daw-ins");
  if (noteBox && !daw.marked.has(`${noteBox.dataset.voice}:${noteBox.dataset.u0}`)) {
    Object.assign(daw, { note: null, tray: null, bars: null });
    daw.sel.clear();
    daw.marked = new Set([`${noteBox.dataset.voice}:${noteBox.dataset.u0}`]);
    renderDaw();
  }
  // Off the notes, on silence of both voices: "Sil" takes that gap out of the song.
  const gap = noteBox ? null : gapAt(unitAt(event.clientX));
  if (gap && (daw.marked.size || daw.note)) {
    Object.assign(daw, { note: null, tray: null, bars: null });
    daw.marked.clear();
    renderDaw();
  }
  const pick = markedPick(), has = pick.vocal.length + pick.ins.length > 0;
  const menu = el("div", "menu daw-menu");
  menu.setAttribute("role", "menu");
  menu.addEventListener("click", (e) => e.stopPropagation());   // the page's menus close on any click
  const item = (label, key, on, run, extra = "") => {
    const button = el("button", "menu-item" + extra);
    button.type = "button";
    button.disabled = !on;
    button.append(el("span", null, null, label), key === "▸" ? Icons.set(el("span", "daw-menu-key"), "chevron-right") : el("span", "daw-menu-key", null, key));
    button.addEventListener("click", () => {
      if (run === sectionList) { sectionList(); return; }
      closeDawMenu();
      $("daw-scroll").focus({ preventScroll: true });   // the keys (⌘Z, ⌘V …) keep working
      run();
    });
    return button;
  };
  // The section names, in place of the menu's items.
  const range = has && markedBars(), extra = trailingBars();
  function sectionList() {
    const [from, to] = range;
    menu.replaceChildren(el("div", "menu-label", null, from === to ? `Ölçü ${from + 1} bölümü` : `Ölçü ${from + 1}–${to + 1} bölümü`),
      ...[...$("daw-label-name").options].map((o) => item(o.textContent, "", true, () => assignDawSection(o.value))));
    place();
  }
  menu.append(
    item("Kes", "⌘X", has, () => deleteDawNotes(true)),
    item("Kopyala", "⌘C", has, copyDawNotes),
    item("Yapıştır (sarı çizgiye)", "⌘V", !!dawClip, pasteDawNotes),
    gap ? item(`Boşluğu sil (${spanText(gap.to - gap.from)})`, "⌫", true, () => deleteDawGap(gap), " danger")
      : item("Sil", "⌫", has, () => deleteDawNotes(false), " danger"),
    el("div", "menu-divider"),
    item("Bölüm ata (verse, chorus …)", "▸", !!range, sectionList),
    el("div", "menu-divider"),
    item(extra ? `Sondaki boşluğu sil (${extra} boş ölçü)` : "Sonda boş ölçü yok", "", !!extra, trimDawEnd),
  );
  const host = $("daw").getBoundingClientRect();
  $("daw").append(menu);
  function place() {
    const x = Math.min(event.clientX, host.right - menu.offsetWidth - 8), y = Math.min(event.clientY, host.bottom - menu.offsetHeight - 8);
    Object.assign(menu.style, { left: x - host.left + "px", top: y - host.top + "px", right: "auto" });
  }
  place();
}

// Painting a track's bars: a drag adds (or, started on a painted bar, removes) the bars it crosses;
// a click adds or removes the whole section under it.
// Bar ranges of a track: a click on an empty place adds that bar, a drag adds the bars it crosses;
// a range's edges stretch or shrink it, its middle moves it; Shift+click adds the whole section.
// Ranges that touch become one.
function paintTrack(event, k) {
  const track = daw.tracks[k];
  const count = daw.tl.bars.length;
  const first = barAt(timeAt(event.clientX));
  const ranges = (track.bars || [[0, count - 1]]).map((r) => [...r]);
  const block = event.target.closest(".daw-track-block");
  const r = block ? Number(block.dataset.r) : -1;
  // The ends of a bar (10 px, more forgiving than the drawn handles) stretch it; the rest moves it.
  const box = block && block.getBoundingClientRect();
  const edge = box ? Math.min(10, box.width / 3) : 0;
  const mode = !block ? "paint" : event.clientX - box.left < edge ? "left" : box.right - event.clientX < edge ? "right" : "move";
  const before = dawSnapshot();
  let moved = false;
  const clamp = (b) => Math.max(0, Math.min(count - 1, b));
  const apply = (next) => {
    const on = barSet(next.filter(([a, z]) => a <= z), count);
    track.bars = on.size === count ? null : toRanges(on);
    daw.tracksDirty = true;
    renderDaw();
  };
  if (event.shiftKey && mode === "paint") {
    const run = daw.sections.find((s) => s.from <= first && first <= s.to) || { from: first, to: first };
    daw.history.push(before);
    apply([...ranges, [run.from, run.to]]);
    renderDawBar();
    return;
  }
  const move = (e) => {
    const b = clamp(barAt(timeAt(e.clientX)));
    if (b === first && !moved) return;
    moved = true;
    const next = ranges.map((x) => [...x]);
    if (mode === "paint") next.push([Math.min(first, b), Math.max(first, b)]);
    else if (mode === "left") next[r][0] = Math.min(b, next[r][1]);
    else if (mode === "right") next[r][1] = Math.max(b, next[r][0]);
    else {
      const shift = Math.max(-ranges[r][0], Math.min(count - 1 - ranges[r][1], b - first));
      next[r] = [ranges[r][0] + shift, ranges[r][1] + shift];
    }
    apply(next);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!moved && mode === "paint") apply([...ranges, [first, first]]);
    if (moved || mode === "paint") daw.history.push(before);
    renderDawBar();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// A finger scrolls the timeline; a tap picks what is under it, and only what is already picked is
// dragged. So a touch anywhere else waits until it is lifted: if it has not moved it was a click.
const DAW_ARMED = ".daw-note.picked, .daw-ins.picked, .daw-note.marked, .daw-ins.marked, .daw-syl.selected, .daw-playhead-grip, .daw-ruler, .daw-track-block";
function onPress(node, armed, press) {
  node.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || event.target.closest(armed)) { press(event); return; }
    if (!event.isPrimary) return;
    const done = (e) => {
      window.removeEventListener("pointerup", done);
      window.removeEventListener("pointercancel", done);
      if (e.type !== "pointerup" || Math.hypot(e.clientX - event.clientX, e.clientY - event.clientY) > 10 || !event.target.isConnected) return;
      press(event);
      window.dispatchEvent(new PointerEvent("pointerup", { clientX: event.clientX, clientY: event.clientY }));
    };
    window.addEventListener("pointerup", done);
    window.addEventListener("pointercancel", done);
  });
}
// A drag the system takes away ends where it is.
window.addEventListener("pointercancel", (event) => {
  if ($("daw").open) window.dispatchEvent(new PointerEvent("pointerup", { clientX: event.clientX, clientY: event.clientY }));
});

onPress($("daw-scroll"), DAW_ARMED, (event) => {
  const target = event.target;
  if (target === $("daw-scroll")) { daw.follow = false; return; }   // its scrollbar
  closeDawMenu();
  if (event.button !== 0) return;   // a right click opens the menu
  if (target.closest(".daw-ask")) return;   // its buttons answer on click
  if (target.closest(".daw-playhead-grip")) { dragPlayhead(event); return; }
  if (target.closest(".daw-track-add")) { addTrack(); return; }
  const trackLabel = target.closest(".daw-track-label");
  if (trackLabel) { openTrackEditor(Number(trackLabel.closest(".daw-track").dataset.track), trackLabel); return; }
  if (target.closest(".daw-label")) return;
  if (target.closest(".daw-ruler")) { dragPlayhead(event); return; }
  const trackRow = target.closest(".daw-track");
  if (trackRow) { paintTrack(event, Number(trackRow.dataset.track)); return; }
  if (target.closest(".daw-tracks-head")) return;

  // Bars: a click on a section takes it whole, a drag takes the bars it crosses.
  if (target.closest(".daw-sections")) {
    const block = target.closest(".daw-section");
    const first = barAt(timeAt(event.clientX));
    let moved = false;
    const move = (e) => {
      const b = barAt(timeAt(e.clientX));
      if (b === first && !moved) return;
      moved = true;
      daw.bars = [Math.min(first, b), Math.max(first, b)];
      renderDaw();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      dawMsg("");
      if (!moved) daw.bars = block ? [Number(block.dataset.from), Number(block.dataset.to)] : [first, first];
      const run = daw.sections.find((s) => s.from === daw.bars[0]);
      if (run && run.label && [...$("daw-label-name").options].some((o) => o.value === run.label)) $("daw-label-name").value = run.label;
      renderDaw();
    };
    Object.assign(daw, { note: null, walk: null, tray: null });
    daw.sel.clear();
    daw.marked.clear();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return;
  }

  const melismaGrip = target.closest(".daw-melisma");
  if (melismaGrip) { dragMelisma(event, Number(melismaGrip.dataset.g)); return; }

  const sylBlock = target.closest(".daw-syl");
  if (sylBlock) {
    const g = Number(sylBlock.dataset.g);
    if (daw.walk) { walkTo({ ...daw.walk, g }); return; }
    const hadNote = !!daw.note || !!daw.bars || daw.marked.size > 0;
    selectDaw(g, event);
    dawMsg("");
    if (hadNote) renderDaw(); else refreshDawSelection();
    if (event.shiftKey || event.metaKey || event.ctrlKey || !daw.sel.has(g)) return;
    dragSelection(event, g);
    return;
  }
  const lyricBlock = target.closest(".daw-lyric-section");
  if (lyricBlock) {
    const k = Number(lyricBlock.dataset.section);
    Object.assign(daw, { tray: null, note: null, bars: null });
    daw.marked.clear();
    daw.sel = new Set(sectionSyllables(k));
    daw.anchor = [...daw.sel][0] ?? null;
    renderDaw();
    return;
  }
  const noteBox = target.closest(".daw-note, .daw-ins, .daw-rest");
  if (noteBox && target.closest(".rz") && daw.tray == null) { dragNoteEdge(event, noteBox, target.classList.contains("rz-left")); return; }
  if (noteBox) {
    if (daw.tray != null && noteBox.dataset.n != null) {
      const out = Align.flow(daw.map, [daw.tray], Number(noteBox.dataset.n), dawCount());
      if (typeof out === "string") { dawMsg(out); return; }
      const placed = daw.tray;
      daw.tray = null;
      daw.sel = new Set([placed]);
      dawChange({ map: out.map, lyrics: daw.lyrics });
      dawMsg(flowMessage(out));
      return;
    }
    const { voice } = noteBox.dataset, bar = Number(noteBox.dataset.bar), k = Number(noteBox.dataset.k);
    const item = [...daw.tl[voice], ...daw.tl.rests[voice]].find((x) => x.bar === bar && x.k === k);
    if (item && item.midi != null && (event.metaKey || event.ctrlKey || daw.multi)) {
      // ⌘/Ctrl+click: the note in or out of the picked notes (the clicked one comes along).
      if (daw.note && !daw.marked.size) { const p = markedPick(); for (const v of ["vocal", "ins"]) for (const u of p[v]) daw.marked.add(`${v}:${u}`); }
      const key = noteKey(item);
      if (daw.marked.has(key)) daw.marked.delete(key); else daw.marked.add(key);
      Object.assign(daw, { note: null, tray: null, bars: null });
      daw.sel.clear();
      renderDaw();
      return;
    }
    if (item && item.midi != null && daw.marked.has(noteKey(item))) { dragMarked(event, item); return; }
    if (item && item.midi != null) dragNote(event, noteBox, item);
    else if (item) pickDawNote(item);
    return;
  }
  if (target.closest(".daw-roll")) { marqueeNotes(event); return; }
  marquee(event);
});

$("daw-scroll").addEventListener("contextmenu", (event) => {
  if (!event.target.closest(".daw-roll") || event.target.closest(".daw-label, .daw-ask")) return;
  event.preventDefault();
  openDawMenu(event);
});
$("daw-scroll").addEventListener("scroll", closeDawMenu);

$("daw-scroll").addEventListener("dblclick", (event) => {
  if (event.target.closest(".daw-ask")) return;
  if (event.target.closest(".daw-roll") && !event.target.closest(".daw-note, .daw-ins, .daw-label")) { placeDawNote(event); return; }
  const trackBlock = event.target.closest(".daw-track-block");
  if (trackBlock) {
    const track = daw.tracks[Number(trackBlock.closest(".daw-track").dataset.track)];
    const ranges = (track.bars || [[0, daw.tl.bars.length - 1]]).filter((_, r) => r !== Number(trackBlock.dataset.r));
    daw.history.push(dawSnapshot());
    track.bars = ranges;
    daw.tracksDirty = true;
    renderDaw();
    dawMsg("Çubuk silindi (geri alınabilir).");
    return;
  }
  const block = event.target.closest(".daw-syl");
  if (block) editDawSyllable(Number(block.dataset.g), block);
});

// The lyrics panel: a click selects a word (a line by its grip, a section by its name); dragging
// takes the selection onto the timeline.
onPress($("daw-words"), ".never", (event) => {
  const word = event.target.closest(".dw-word"), grip = event.target.closest(".dw-grip"), head = event.target.closest(".dw-section");
  if (!word && !grip && !head) return;
  event.preventDefault();
  let unit;
  if (head) unit = sectionSyllables(Number(head.dataset.section));
  else unit = (word || grip).dataset[word ? "gs" : "line"].split(",").map(Number);
  if (word && event.altKey) unit = [unit[0]];
  selectDaw(unit[0], event, unit);
  if (daw.note || daw.bars) renderDaw(); else refreshDawSelection();
  // A plain click shows where the word is now; scrolling at the start of a drag would move the
  // place it is dropped on.
  const x0 = event.clientX, y0 = event.clientY;
  window.addEventListener("pointerup", (e) => {
    if (Math.hypot(e.clientX - x0, e.clientY - y0) >= 4) return;
    const placed = unit.map((g) => daw.map[g]).find((n) => n != null);
    if (dawNarrow.matches) showDawSide(false);
    if (placed != null) scrollDawTo(daw.tl.vocal[placed].t0);
  }, { once: true });
  if (event.shiftKey || event.metaKey || event.ctrlKey || !daw.sel.size) return;
  dragSelection(event, Math.min(...daw.sel), { fromPanel: true });
});
$("daw-words").addEventListener("dblclick", (event) => {
  const word = event.target.closest(".dw-word");
  if (!word) return;
  const g = Number(word.dataset.gs.split(",")[0]);
  const block = daw.els.sylls.get(g);
  if (block) editDawSyllable(g, block);
});

$("daw-set-section").addEventListener("click", () => {
  if (!daw.bars || scoreLocked()) return;
  dawScore(ScoreModel.setSection(daw.model, daw.bars[0], daw.bars[1], $("daw-label-name").value), null);
});

$("daw-swap").addEventListener("click", () => {
  if (!daw.bars || scoreLocked()) return;
  const [a, b] = daw.bars;
  const { model, from, to } = ScoreModel.swapVoices(daw.model, a, b);
  dawScore(model, null, [from, to]);
  if (from !== a || to !== b) {
    dawMsg(`Bağlı (uzatılan) bir nota bölünmesin diye seçim ölçü ${from + 1}–${to + 1} olarak ayarlandı; bağlı nota devamıyla aynı seste kaldı. ${$("daw-msg").textContent}`);
  }
});

$("daw-play").addEventListener("click", dawPlay);
// Horizontal zoom around a point of the view (the pointer, else the playhead when it is in view,
// else the middle): the moment under it stays where it was.
function zoomDaw(factor, clientX) {
  const scroll = $("daw-scroll"), box = scroll.getBoundingClientRect();
  const pps = Math.max(8, Math.min(1500, daw.pps * factor));
  if (pps === daw.pps) return;
  if (clientX == null) {
    const head = box.left + dawX(daw.pos) - scroll.scrollLeft;
    clientX = head > box.left + DAW_LEFT && head < box.right ? head : box.left + box.width / 2;
  }
  const t = Math.max(0, timeAt(clientX));
  daw.pps = pps;
  renderDaw();
  scroll.scrollLeft = Math.max(0, dawX(t) - (clientX - box.left));
}
$("daw-zoom-in").addEventListener("click", () => zoomDaw(1.4));
$("daw-zoom-out").addEventListener("click", () => zoomDaw(1 / 1.4));
// ⌘/Ctrl + wheel and a trackpad pinch zoom the time axis at the pointer.
$("daw-scroll").addEventListener("wheel", (event) => {
  if (!(event.ctrlKey || event.metaKey)) { if (event.deltaX || event.shiftKey) daw.follow = false; return; }
  event.preventDefault();
  zoomDaw(Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.0025)), event.clientX);
}, { passive: false });
// Two fingers zoom too.
let dawPinch = null;
$("daw-scroll").addEventListener("touchstart", (event) => {
  const [a, b] = event.touches;
  dawPinch = b ? { gap: Math.max(20, Math.abs(a.clientX - b.clientX)), pps: daw.pps, frame: 0 } : null;
}, { passive: true });
$("daw-scroll").addEventListener("touchmove", (event) => {
  const [a, b] = event.touches;
  if (!dawPinch || !b) return;
  if (event.cancelable) event.preventDefault();
  const pinch = dawPinch, to = pinch.pps * Math.max(20, Math.abs(a.clientX - b.clientX)) / pinch.gap, mid = (a.clientX + b.clientX) / 2;
  cancelAnimationFrame(pinch.frame);
  pinch.frame = requestAnimationFrame(() => zoomDaw(to / daw.pps, mid));
}, { passive: false });
$("daw-undo").addEventListener("click", () => {
  const last = daw.history.pop();
  if (!last) return;
  if (last.abc !== daw.abc) { dawPause(); if (daw.synth) { daw.synth.stop(); daw.synth = null; } }
  const lyricsChanged = last.lyrics !== daw.lyrics;
  Object.assign(daw, last);
  if (lyricsChanged) { daw.sel.clear(); $("daw-lyrics-text").value = daw.lyrics; }
  if (daw.note) daw.sel.clear();
  daw.marked.clear();
  if (daw.walk) walkSelect();
  closeTrackEditor();
  dawMsg("Geri alındı.");
  renderDaw();
  if (lyricsChanged) renderDawWords();
});
$("daw-tidy").addEventListener("click", tidyDaw);
$("daw-midi-out").addEventListener("click", exportDawMidi);
$("daw-midi-in").addEventListener("click", () => { if (!scoreLocked()) $("daw-midi-file").click(); });
$("daw-midi-file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) importDawMidi(new Uint8Array(await file.arrayBuffer()), file.name);
});
$("daw-auto").addEventListener("click", () => {
  daw.sel.clear();
  daw.walk = null;
  dawChange({ map: Align.autoAlign(daw.tl, daw.lyrics), lyrics: daw.lyrics, melisma: daw.melisma.map(() => null) });
  dawMsg("Sözler melodinin cümlelerine göre baştan yerleşti; beğenmezsen Geri al.");
});

// ---- the lyrics text: what is typed is on the notes at once

// Lyrics `text` in place of the ones in `base` ({ lyrics, map, melisma }): the syllables that were there
// keep their notes (a corrected one too), new ones go in between them; lyrics with little left of the
// old ones are laid out anew.
function relay(base, text) {
  const total = LyricsLayout.allSyllables(text).length, count = dawCount();
  const carried = total ? LyricsLayout.carryLayout(base.lyrics, text, base.map, count) : null;
  if (!carried || carried.kept < 0.4 * Math.min(total, base.map.length)) {
    return { lyrics: text, map: total ? Align.autoAlign(daw.tl, text, { early: total < 0.7 * count }) : [], melisma: new Array(total).fill(null) };
  }
  return { lyrics: text, ...Placing.settle({ map: carried.map, melisma: LyricsLayout.carryBySyllable(base.lyrics, text, base.melisma) }, count) };
}

const dawTyping = { timer: 0, base: null, last: null };
function typeDawLyrics() {
  clearTimeout(dawTyping.timer);
  const text = $("daw-lyrics-text").value.trimEnd();
  if (text === daw.lyrics) return;
  // One step to undo for everything typed in a row, always laid from how it was before it: letters
  // half typed do not move anything for good.
  if (!dawTyping.base || dawTyping.last !== daw.map) {
    dawTyping.base = { lyrics: daw.lyrics, map: daw.map, melisma: daw.melisma };
    daw.history.push(dawSnapshot());
  }
  Object.assign(daw, relay(dawTyping.base, text), { layoutDirty: true, tray: null, walk: null });
  dawTyping.last = daw.map;
  daw.sel.clear();
  dawMsg("");
  renderDaw();
  renderDawWords();
  showDawCaret();
}
// The word the caret is in, shown on the timeline.
function showDawCaret() {
  const at = $("daw-lyrics-text").selectionStart;
  const g = daw.sylls.findIndex((s) => s.from <= at && at <= s.to);
  if (g < 0 || daw.walk || $("daw-lyrics-text").value.trimEnd() !== daw.lyrics) return;
  Object.assign(daw, { note: null, bars: null, tray: null });
  daw.marked.clear();
  daw.sel = new Set(Align.wordOf(daw.sylls, g));
  daw.anchor = g;
  renderDaw();
  const n = daw.map[g];
  if (n == null) return;
  if (!daw.playing) dawSeek(daw.tl.vocal[n].t0);
  scrollDawTo(daw.tl.vocal[n].t0);
}
$("daw-lyrics-text").addEventListener("input", () => { clearTimeout(dawTyping.timer); dawTyping.timer = setTimeout(typeDawLyrics, 200); });
$("daw-lyrics-text").addEventListener("blur", () => { typeDawLyrics(); dawTyping.base = null; });
$("daw-lyrics-text").addEventListener("click", showDawCaret);
$("daw-lyrics-text").addEventListener("keyup", (event) => { if (/^(Arrow|Home|End|Page)/.test(event.key)) showDawCaret(); });

for (const button of document.querySelectorAll("#daw-side-tabs [data-tab]")) {
  button.addEventListener("click", () => {
    $("daw-side").classList.toggle("editing", button.dataset.tab === "write");
    for (const other of document.querySelectorAll("#daw-side-tabs [data-tab]")) other.classList.toggle("on", other === button);
  });
}
function showDawSide(on) {
  $("daw").classList.toggle("no-side", !on);
  $("daw-side-toggle").setAttribute("aria-pressed", String(on));
  renderDaw();
}
$("daw-side-toggle").addEventListener("click", () => showDawSide($("daw").classList.contains("no-side")));
$("daw-side-close").addEventListener("click", () => showDawSide(false));

// ---- the occasional tools, under one menu

$("daw-more-btn").addEventListener("click", (event) => {
  event.stopPropagation();   // the page closes its menus on any click
  const was = $("daw-more").classList.contains("hidden");
  closeMenus();
  $("daw-more").classList.toggle("hidden", !was);
  $("daw-more-btn").setAttribute("aria-expanded", String(was));
  $("daw-chords").classList.toggle("hidden", !daw.tl.chords.length);
  $("daw-chords").setAttribute("aria-checked", String(chordSound.on));
  Icons.set($("daw-chords"), chordSound.on ? "volume-2" : "volume-x", chordSound.on ? "Akor sesini kapat (yalnız melodi)" : "Akor sesini aç");
  Icons.set($("daw-full"), daw.full ? "check" : "guitar", daw.full ? "Akorlar ve enstrüman izleri görünüyor" : "Akorları ve enstrüman izlerini göster");
});
// The chords' sound on or off; a song that is playing goes on from where it is.
$("daw-chords").addEventListener("click", () => {
  chordSound.set(!chordSound.on);
  const playing = daw.playing;
  dawPause();
  daw.synth = null;
  if (playing) dawPlay();
  dawMsg(chordSound.on ? "Dinlerken akorlar da çalıyor." : "Akor sesi kapalı: yalnız melodi çalıyor.");
});
$("daw-full").addEventListener("click", () => {
  daw.full = !daw.full;
  localStorage.setItem("yue.dawFull", daw.full ? "1" : "0");
  closeTrackEditor();
  renderDaw();
});
$("daw-help-open").addEventListener("click", () => $("daw-help").showModal());
$("daw-help-close").addEventListener("click", () => $("daw-help").close());

// ---- tracks

function addTrack() {
  daw.history.push(dawSnapshot());
  daw.tracks.push({ id: dawId(), instrument: "strings", feel: [], text: "", bars: [], lead: false });
  daw.tracksDirty = true;
  renderDaw();
  const label = document.querySelector(`.daw-track[data-track="${daw.tracks.length - 1}"] .daw-label`);
  openTrackEditor(daw.tracks.length - 1, label);
}

function closeTrackEditor() {
  daw.trackOpen = null;
  $("daw-track-pop").classList.add("hidden");
}

function openTrackEditor(k, anchor) {
  const track = daw.tracks[k];
  if (!track) return;
  daw.trackOpen = k;
  const pop = $("daw-track-pop");
  const known = Arrange.INSTRUMENTS.some(([en]) => en === track.instrument);
  $("dt-instrument").replaceChildren(...Arrange.INSTRUMENTS.map(([en, tr]) => new Option(tr, en)), new Option("Diğer (kendin yaz)…", ""));
  $("dt-instrument").value = known ? track.instrument : "";
  $("dt-custom").value = known ? "" : track.instrument;
  $("dt-custom").classList.toggle("hidden", known);
  $("dt-text").value = track.text || "";
  $("dt-lead").checked = !!track.lead;
  $("dt-feel").replaceChildren(...Arrange.FEELS.map(([en, tr]) => {
    const chip = el("button", "chip" + ((track.feel || []).includes(en) ? " on" : ""), null, tr);
    chip.type = "button";
    chip.dataset.feel = en;
    chip.title = en;
    return chip;
  }));
  renderTrackPhrase();
  pop.classList.remove("hidden");
  // Beside the track's name, below its row or (no room there) above it, so the row stays visible.
  const host = $("daw").getBoundingClientRect(), box = (anchor || $("daw-scroll")).getBoundingClientRect();
  const below = box.bottom - host.top + 4, above = box.top - host.top - pop.offsetHeight - 4;
  const top = below + pop.offsetHeight <= host.height - 12 ? below : Math.max(56, above);
  Object.assign(pop.style, { left: Math.max(8, box.right - host.left + 8) + "px", top: top + "px" });
}

function editTrack(change) {
  const track = daw.tracks[daw.trackOpen];
  if (!track) return;
  daw.history.push(dawSnapshot());
  change(track);
  daw.tracksDirty = true;
  renderDaw();
  renderTrackPhrase();
}

function renderTrackPhrase() {
  const track = daw.tracks[daw.trackOpen];
  if (!track) return;
  $("dt-phrase").textContent = Arrange.trackPhrase(track, daw.sections, daw.tl.bars.length)
    || "— (henüz bir yere çubuk eklenmedi; şeritte başlayacağı ölçüye tıkla ya da sürükle)";
  for (const chip of $("dt-feel").children) chip.classList.toggle("on", (track.feel || []).includes(chip.dataset.feel));
}

$("dt-instrument").addEventListener("change", () => {
  const value = $("dt-instrument").value;
  $("dt-custom").classList.toggle("hidden", !!value);
  if (value) editTrack((t) => { t.instrument = value; });
  else $("dt-custom").focus();
});
$("dt-custom").addEventListener("input", () => editTrack((t) => { t.instrument = $("dt-custom").value.trim().slice(0, 80); }));
$("dt-text").addEventListener("input", () => editTrack((t) => { t.text = $("dt-text").value.slice(0, 300); }));
$("dt-lead").addEventListener("change", () => editTrack((t) => { t.lead = $("dt-lead").checked; }));
$("dt-feel").addEventListener("click", (event) => {
  const chip = event.target.closest("[data-feel]");
  if (!chip) return;
  editTrack((t) => {
    const feel = new Set(t.feel || []);
    if (feel.has(chip.dataset.feel)) feel.delete(chip.dataset.feel); else feel.add(chip.dataset.feel);
    t.feel = [...feel].slice(0, 12);
  });
});
$("dt-all").addEventListener("click", () => editTrack((t) => { t.bars = null; }));
$("dt-none").addEventListener("click", () => editTrack((t) => { t.bars = []; }));
$("dt-delete").addEventListener("click", () => {
  const k = daw.trackOpen;
  if (k == null) return;
  daw.history.push(dawSnapshot());
  daw.tracks.splice(k, 1);
  daw.tracksDirty = true;
  closeTrackEditor();
  renderDaw();
});
$("dt-close").addEventListener("click", closeTrackEditor);

// ---- what YuE2 will get

function dawBaseStyle() {
  const item = daw.item;
  if (item && source && source.id === item.id && $("style").value.trim()) return $("style").value.trim();
  return (item && item.style) || (daw.job && (daw.job.style_base || daw.job.style)) || "";
}

$("daw-preview").addEventListener("click", () => {
  try {
    const compiled = Arrange.compile({ abc: daw.abc, lyrics: daw.lyrics, map: daw.map, melisma: daw.melisma, tracks: daw.tracks, style: dawBaseStyle(),
      chords: !(daw.design && daw.design.harmony === "free") });
    showYuePreview(compiled, daw.design ? `${daw.item.name} · ${daw.design.name}` : daw.job.title, dawDirty() || daw.layoutFresh);
  } catch (error) { dawMsg(`Önizleme hazırlanamadı: ${error.message}`); }
});

// ---- saving

$("daw-save").addEventListener("click", async () => {
  typeDawLyrics();
  const notes = [];
  $("daw-save").disabled = true;
  const at = () => Timeline.onsets(daw.tl, daw.map);
  // The syllables' notes, and how many notes the hand-set melismas take.
  const layoutOf = () => ({ at: at(), ...(daw.melisma.some((k) => k != null) ? { melisma: daw.melisma } : {}) });
  const trackList = () => daw.tracks.map(({ id, instrument, feel, text, bars, lead }) => ({ id, instrument, feel: feel || [], text: text || "", bars: bars ?? null, lead: !!lead }));
  try {
    if (daw.design) {
      // Everything belongs to the eser tasarımı; the source and the recording stay as they are.
      const design = daw.design;
      const body = {};
      if (daw.scoreDirty) body.abc = daw.abc;
      if (daw.scoreDirty || daw.layoutDirty || daw.layoutFresh) body.lyrics_layout = layoutOf();
      if (daw.lyrics !== (design.lyrics || "")) body.lyrics = daw.lyrics;
      if (daw.tracksDirty) body.tracks = trackList();
      if (Object.keys(body).length) {
        const updated = await api(`/designs/${design.id}`, { method: "PATCH", body: JSON.stringify(body) });
        daw.design = updated;
        updateDesign(updated);
        if (body.lyrics != null && source && source.design_id === design.id) $("lyrics").value = daw.lyrics;
        const what = [body.abc && "nota", body.lyrics_layout && "hece yerleşimi", body.lyrics != null && "söz", body.tracks && "izler"].filter(Boolean);
        notes.push(`${what.join(", ").replace(/^./, (c) => c.toUpperCase())} «${updated.name}» eser tasarımına kaydedildi; onunla yapılacak düzenlemeler bunlarla hazırlanır.`);
      }
      daw.scoreDirty = daw.layoutDirty = daw.tracksDirty = daw.layoutFresh = false;
    } else if (daw.ctx === "job" && daw.scoreDirty && daw.item) {
      // An arrangement's score edited: kept as a new eser tasarımı of its source.
      const job = daw.job;
      const made = await api(`/sources/${daw.item.id}/designs`, { method: "POST", body: JSON.stringify({
        name: `${job.title} notası`, abc: daw.abc, lyrics: daw.lyrics, lyrics_layout: layoutOf(), tracks: trackList(),
        origin: `«${job.title}» düzenlemesinden`,
        // The arrangement's accompaniment goes on: with chords if it was made with them.
        harmony: job.cot === "full" ? "chords" : "free",
      }) });
      daw.design = made;
      daw.origin = `eser tasarımı «${made.name}»`;
      updateDesign(made);
      daw.scoreDirty = daw.layoutDirty = daw.tracksDirty = daw.layoutFresh = false;
      notes.push(`Nota, söz ve hece yerleşimi "${daw.item.name}" bestesinde «${made.name}» adlı yeni eser tasarımı olarak kaydedildi. Ondan düzenleme yapmak için bestede "Bununla düzenle"yi seç.`);
    } else if (daw.layoutDirty) {
      const job = daw.job;
      const changed = daw.lyrics !== (job.lyrics || "");
      const layout = changed ? { ...layoutOf(), lyrics: daw.lyrics } : layoutOf();
      const updated = await api(`/jobs/${job.id}`, { method: "PATCH", body: JSON.stringify({ lyrics_layout: layout, lyrics_start: null }) });
      jobs = jobs.map((j) => (j.id === updated.id ? updated : j));
      job.lyrics_layout = layout;
      job.lyrics_start = null;
      score.layout = LyricsLayout.normalize(layout);
      daw.layoutDirty = false;
      notes.push("Hece yerleşimi bu düzenlemeye kaydedildi.");
      const item = daw.item;
      if (changed && item && daw.lyrics !== (item.lyrics || "")) {
        const other = item.lyrics && item.lyrics !== job.lyrics ? "\n\nDikkat: bestenin kayıtlı sözü bu düzenlemeninkinden farklı; düzeltilmiş sözle değiştirilir." : "";
        if (confirm(`Sözdeki harfleri değiştirdin. "${item.name}" bestesinin sözü de bu sözle güncellensin mi? Bu besteden yapılacak yeni düzenlemeler düzeltilmiş sözle üretilir (YuE2 sözü okur).${other}`)) {
          await saveSourceText(item, item.style || "", daw.lyrics);
          renderSources();
          notes.push("Bestenin sözü de güncellendi.");
        }
      }
    }
    dawMsg(notes.join(" "));
  } catch (error) {
    dawMsg(`Kaydedilemedi: ${error.message}`);
  }
  renderDawBar();
});

const fmtStamp = (seconds) => new Date(seconds * 1000).toLocaleString("tr-TR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function closeDaw() {
  typeDawLyrics();
  if (dawDirty() && !confirm("Kaydedilmemiş değişiklikler silinsin mi?")) return;
  dawPause();
  if (daw.synth) { daw.synth.stop(); daw.synth = null; }
  closeTrackEditor();
  $("daw").close();
  if (daw.ctx === "job") {
    layLyrics();
    drawScore();
    setScoreButtons(true);
  } else {
    renderSources();
    updateCreate();
  }
}
$("daw-close").addEventListener("click", closeDaw);
$("daw").addEventListener("cancel", (event) => { event.preventDefault(); closeDaw(); });
$("score-daw").addEventListener("click", openDaw);
window.addEventListener("resize", () => { if ($("daw").open) renderDaw(); });
// The on-screen keyboard takes the lower half of a phone: the editor keeps to what is left of it.
if (window.visualViewport) {
  const fit = () => {
    const view = window.visualViewport, short = dawNarrow.matches && view.scale < 1.05 && window.innerHeight - view.height > 80;
    $("daw").style.height = short ? `${view.height}px` : "";
    $("daw").style.top = short ? `${view.offsetTop}px` : "";
    if ($("daw").open) renderDaw();
  };
  window.visualViewport.addEventListener("resize", fit);
  window.visualViewport.addEventListener("scroll", () => { if ($("daw").style.height) $("daw").style.top = `${window.visualViewport.offsetTop}px`; });
}
