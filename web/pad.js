"use strict";
// The key pad under the timeline (daw.js): correcting notes and words with a few big keys, like a
// game pad, on a phone as on a desk. The arrows walk from note to note (or word to word), the keys
// next to them change what is picked. The pad shows the keys for what is picked:
//   note  a vocal or instrument note, or several (daw.note, daw.marked)
//   word  syllables, taken as a syllable, a word, a line or everything from there on (daw.sel)
//   walk  laying the words note by note: at each note one key says what is sung there (daw.walk)
//   bars  bars of the section lane (daw.bars)
// The keyboard does the same things.

daw.ripple = localStorage.getItem("yue.dawRipple") === "1";   // what follows moves along with early/late, shorter/longer

const padMode = () => (daw.walk ? "walk" : daw.bars ? "bars" : daw.note || daw.marked.size ? "note" : daw.sel.size ? "word" : daw.padMode);
const padLayout = () => ({ map: daw.map, melisma: daw.melisma });
const sylText = (g) => daw.sylls[g].text;
const sylsOn = (n) => daw.map.map((m, g) => (m === n ? g : -1)).filter((g) => g >= 0);
const quote = (gs) => {
  const text = gs.map((g, i) => sylText(g) + (daw.sylls[g].joined || i === gs.length - 1 ? "" : " ")).join("");
  return `«${text.length > 26 ? text.slice(0, 25) + "…" : text}»`;
};

// The picked note or rest on the timeline.
function padItem() {
  const pick = daw.note;
  return pick && [...daw.tl[pick.voice], ...daw.tl.rests[pick.voice]].find((x) => x.bar === pick.bar && x.k === pick.k);
}

function renderPad() {
  const mode = padMode(), pad = $("daw-pad");
  if (mode === "note" || mode === "word") daw.padMode = mode;
  pad.dataset.mode = mode;
  for (const button of document.querySelectorAll("#pad-tabs [data-pad]")) button.classList.toggle("on", button.dataset.pad === (mode === "walk" ? "word" : mode));
  for (const button of document.querySelectorAll("#daw-selmode [data-mode]")) button.classList.toggle("on", button.dataset.mode === daw.selMode);
  const item = padItem(), sounding = !!item && item.midi != null, many = daw.marked.size;
  $("daw-info").textContent = padInfo(mode, item);
  const can = {
    early: sounding || many, late: sounding || many, shorter: sounding, longer: sounding, split: sounding, delete: sounding || many,
    join: sounding || many > 1, add: !!item, "octave-up": sounding || many, "octave-down": sounding || many,
    back: daw.sel.size, on: daw.sel.size, "hold-less": daw.sel.size, "hold-more": daw.sel.size, lay: daw.sel.size, spell: daw.sel.size, walk: daw.sylls.length,
    undo: daw.history.length,
  };
  for (const key of pad.querySelectorAll("[data-key]")) if (key.dataset.key in can) key.disabled = !can[key.dataset.key];
  pad.querySelector('[data-key="up"] span').textContent = mode === "word" ? "satır" : "tiz";
  pad.querySelector('[data-key="down"] span').textContent = mode === "word" ? "satır" : "pes";
  Icons.set(pad.querySelector('[data-key="play"]'), daw.playing ? "pause" : "play");
  $("pad-multi").setAttribute("aria-pressed", String(daw.multi));
  $("pad-ripple").setAttribute("aria-pressed", String(daw.ripple));
  if (daw.walk) {
    const { g } = daw.walk;
    $("pad-next").textContent = sylText(g);
    $("pad-prev").textContent = g ? `${sylText(g - 1)}—` : "—";
    pad.querySelector('[data-key="walk-hold"]').disabled = !g || daw.map[g - 1] == null || daw.map[g - 1] >= daw.walk.n;
  }
  if (mode === "bars") {
    const [a, b] = daw.bars;
    $("daw-info").textContent = a === b ? `Ölçü ${a + 1} seçili` : `Ölçü ${a + 1}–${b + 1} seçili`;
  }
  const compare = compareText(), loose = daw.map.filter((n) => n == null).length;
  $("daw-compare").classList.toggle("hidden", !compare.text);
  $("daw-compare").classList.toggle("warn", compare.warn);
  Icons.set($("daw-compare"), compare.warn ? "triangle-alert" : "check", loose ? `${loose} hece notasız` : compare.warn ? "Bölümler farklı" : "Sözler yerinde");
  $("daw-compare").title = compare.text;
}

function padInfo(mode, item) {
  if (daw.tray != null) return `${quote([daw.tray])} için bir notaya dokun`;
  if (mode === "walk") return "Ne söylensin?";
  if (daw.marked.size) return `${daw.marked.size} nota seçili`;
  if (mode === "note") {
    if (!item) return "Bir notaya dokun ya da oklara bas";
    const on = item.voice === "vocal" && item.midi != null ? sylsOn(item.number) : [];
    return [item.midi == null ? "Sus" : item.name, durationText(item.u1 - item.u0).replace(/ \(.*/, ""), on.length ? quote(on) : "",
      item.voice === "ins" ? "enstrüman" : "", `ölçü ${item.bar + 1}`].filter(Boolean).join(" · ");
  }
  const gs = [...daw.sel].sort((a, b) => a - b);
  if (!gs.length) return daw.sylls.length ? "Bir heceye dokun ya da oklara bas" : "Söz yok: Söz panelinde yaz";
  const n = daw.map[gs[0]];
  return `${quote(gs)} · ${n == null ? "notasız" : `ölçü ${daw.tl.vocal[n].bar + 1}, ${daw.tl.vocal[n].name}`}`;
}

// ---- walking around

function pickSyllable(g) {
  if (g < 0 || g >= daw.sylls.length) return;
  const redraw = daw.note || daw.bars || daw.marked.size || daw.walk;
  Object.assign(daw, { note: null, bars: null, tray: null, walk: null, multi: false, anchor: g });
  daw.marked.clear();
  daw.sel = new Set(clickUnit(g));
  dawMsg("");
  if (redraw) renderDaw(); else refreshDawSelection();
  hearSyllable(g);
}
function hearSyllable(g) {
  const n = daw.map[g];
  if (n == null) return;
  const note = daw.tl.vocal[n];
  if (!daw.playing) { dawSeek(note.t0); playPitch(note.midi); }
  scrollDawTo(note.t0);
}

// Left or right: the next unit (syllable, word …) before or after the picked one.
function stepSyllable(by) {
  if (!daw.sylls.length) return;
  if (!daw.sel.size) { pickSyllable(nearSyllable()); return; }
  const gs = [...daw.sel], first = Math.min(...gs);
  const from = daw.selMode === "rest" ? Align.wordOf(daw.sylls, first) : gs;
  pickSyllable(by > 0 ? Math.max(...from) + 1 : daw.selMode === "syllable" ? first - 1 : clickHead(first - 1));
}
const clickHead = (g) => (g < 0 ? -1 : daw.selMode === "line" ? clickUnit(g)[0] : Align.wordOf(daw.sylls, g)[0]);

function stepLine(by) {
  if (!daw.sel.size) { stepSyllable(by); return; }
  const { lines } = Align.lyricLines(daw.lyrics), g = Math.min(...daw.sel);
  const line = lines[lines.findIndex((l) => l.gs.includes(g)) + by];
  if (line) pickSyllable(line.gs[0]);
}

// The syllable on the picked note or the one before it, else the one nearest to the playhead.
function nearSyllable() {
  const item = padItem();
  const t = item ? item.t0 : daw.pos;
  let best = 0;
  daw.map.forEach((n, g) => { if (n != null && daw.tl.vocal[n].t0 <= t + 1e-6) best = g; });
  return best;
}
function nearNote() {
  const gs = [...daw.sel].sort((a, b) => a - b), n = gs.map((g) => daw.map[g]).find((m) => m != null);
  if (n != null) return daw.tl.vocal[n];
  return daw.tl.vocal.find((v) => v.t1 > daw.pos + 1e-6) || daw.tl.vocal[daw.tl.vocal.length - 1] || daw.tl.ins[0];
}

function stepNote(by) {
  if (daw.multi || daw.marked.size) { growMarks(by); return; }
  if (!daw.note) { const item = nearNote(); if (item) pickDawNote(item); return; }
  stepDawNote(by);
}
// With several notes picked: the next one joins them.
function growMarks(by) {
  const all = ["vocal", "ins"].map((voice) => daw.tl[voice].filter((n) => daw.marked.has(noteKey(n)))).find((list) => list.length);
  const list = all && daw.tl[all[0].voice];
  const next = all ? list[list.indexOf(by > 0 ? all[all.length - 1] : all[0]) + by] : nearNote();
  if (!next) return;
  daw.marked.add(noteKey(next));
  daw.note = null;
  renderDaw();
  scrollDawTo(next.t0);
  if (!daw.playing) playPitch(next.midi);
}

for (const button of document.querySelectorAll("#pad-tabs [data-pad]")) {
  button.addEventListener("click", () => {
    if (button.dataset.pad === "word") {
      if (padMode() !== "word" || !daw.sel.size) { daw.padMode = "word"; if (daw.sylls.length) pickSyllable(nearSyllable()); else { Object.assign(daw, { note: null, bars: null }); daw.marked.clear(); renderDaw(); } }
    } else if (padMode() !== "note" || !daw.note) {
      const item = nearNote();
      Object.assign(daw, { walk: null, bars: null, padMode: "note" });
      if (item) pickDawNote(item); else renderDaw();
    }
  });
}

// ---- changing notes

// A corrected score from ScoreModel: the changed note stays picked and is heard.
function padScore(result, voice, layout, message, { hear = false } = {}) {
  dawScore(result.model, result.sel ? { voice: result.sel.voice || voice, bar: result.sel.bar, k: result.sel.note } : null, null, layout ? layout.map : daw.map, null, layout && layout.melisma);
  const item = padItem();
  if (item && !daw.playing) { dawSeek(item.t0); if (hear && item.midi != null) playPitch(item.midi); }
  if (item) scrollDawTo(item.t0);
  if (message && !$("daw-msg").textContent) dawMsg(message);
}

// The first and last note of the phrase a vocal note is in.
function phraseZones() {
  const zones = [];
  for (const { notes } of Align.phrases(daw.tl)) for (const n of notes) zones[n] = [notes[0], notes[notes.length - 1]];
  return (n) => zones[n];
}

// The phrase of vocal notes first..last once `gone` of them are away: [first note, last note].
function zoneWithout(first, last, gone) {
  const ps = Align.phrases(daw.tl);
  const lo = ps.find((p) => p.notes.includes(first)).notes[0], hi = ps.find((p) => p.notes.includes(last)).notes.slice(-1)[0] - gone;
  return hi < lo ? null : [lo, hi];
}

function joinPicked() {
  const pick = markedPick();
  if (pick.vocal.length && pick.ins.length) throw new Error("Vokal ve enstrüman notası birleşmez; aynı sesten notalar seç.");
  const voice = pick.vocal.length ? "vocal" : "ins", u0s = pick[voice];
  const result = ScoreModel.joinNotes(daw.model, voice, u0s);
  let layout = null, said = "";
  if (voice === "vocal") {
    const first = daw.tl.vocal.find((n) => n.u0 === Math.min(...u0s)).number;
    layout = Placing.dropNotes(padLayout(), first, result.gone, dawCount() - result.gone, zoneWithout(first, first + result.gone, result.gone));
    if (layout.shared) said = `; ${layout.shared} hece sığmadı, aynı notayı paylaşıyor`;
    else if (layout.moved) said = "; sonraki heceler bir nota kaydı";
  }
  daw.marked.clear();
  daw.multi = false;
  padScore(result, voice, layout, `${result.gone + 1} nota birleşti${said}.`, { hear: true });
}

const NOTE_KEYS = {
  up: (item) => shiftPitch(item, 1), down: (item) => shiftPitch(item, -1),
  "octave-up": (item) => shiftPitch(item, 12), "octave-down": (item) => shiftPitch(item, -12),
  early: (item) => moveInTime(item, -stepUnits()), late: (item) => moveInTime(item, stepUnits()),
  longer: (item) => changeLength(item, stepUnits()), shorter: (item) => changeLength(item, -stepUnits()),
  join: joinPicked,
  split(item) {
    padScore(ScoreModel.splitNote(daw.model, item.voice, item.u0), item.voice, item.voice === "vocal" ? Placing.addNote(padLayout(), item.number, true) : null, 
      // One syllable over two notes of one pitch is one note for the model (Arrange.compile joins them).
      item.voice === "vocal" && daw.sung.has(item.number) && sylsOn(item.number).length < 2
        ? "Nota ikiye bölündü. Ayrı ayrı vurulsun istersen ikincisine de hece koy; tek heceyle modele bir nota gider." : "Nota ikiye bölündü.");
  },
  add(item) {
    if (item.midi == null) {   // a rest: a note in it
      const result = ScoreModel.editNote(daw.model, item.voice, { bar: item.bar, note: item.k }, "note", {});
      dawScore(result.model, { voice: item.voice, bar: result.sel.bar, k: result.sel.note }, null);
      playPitch(padItem().midi);
      return;
    }
    const result = ScoreModel.addAfter(daw.model, item.voice, item.u0, Math.min(stepUnits(), item.u1 - item.u0));   // after a fast note, another fast one
    if (!result) { NOTE_KEYS.split(item); dawMsg("Arkasında boş yer yoktu, nota ikiye bölündü; → ile yenisine geç."); return; }
    padScore(result, item.voice, item.voice === "vocal" ? Placing.addNote(padLayout(), item.number) : null, "Yeni nota eklendi; ↑ ↓ ile perdesini ayarla.", { hear: true });
  },
  delete: () => deleteDawNotes(false),
};

function shiftPitch(item, semitones) {
  if (daw.marked.size) { moveMarked(0, semitones); return; }
  const result = ScoreModel.editNote(daw.model, item.voice, { bar: item.bar, note: item.k }, "pitch", { semitones });
  padScore(result, item.voice, null, "", { hear: true });
}
function moveInTime(item, by) {
  if (daw.marked.size) { moveMarked(by, 0); return; }
  // A gap smaller than the step closes first.
  const notes = daw.tl[item.voice], beside = notes[notes.indexOf(item) + Math.sign(by)];
  const gap = by < 0 ? item.u0 - (beside ? beside.u1 : 0) : beside && !daw.ripple ? beside.u0 - item.u1 : 0;
  if (gap > 0 && gap < Math.abs(by)) by = Math.sign(by) * gap;
  if (daw.ripple) shiftDawFrom(item, by);
  else padScore(ScoreModel.nudgeNote(daw.model, item.voice, item.u0, by), item.voice);
}
function changeLength(item, step) {
  const by = ScoreModel.lengthStep(daw.model, item.u1 - item.u0, step);
  if (!by) throw new Error("Onaltılık en kısa nota. İki hızlı vuruş için sekizlik bir notayı «Böl».");
  if (daw.ripple) {
    const end = item.u1 + by;
    padScore(ScoreModel.resizeNote(daw.model, item.voice, item.u0, item.u0, end, "ripple"), item.voice, null, "Devamı da kaydı.");
    return;
  }
  const result = ScoreModel.stretchNote(daw.model, item.voice, item.u0, by);
  padScore(result, item.voice, null, result.trimmed ? "Sonraki nota o kadar geç başlıyor; hepsi kaysın istersen «Devamıyla»yı aç."
    : by < 0 && by > step ? "Nota yarıya indi; hemen arkasına hızlı bir vuruş daha için «Ekle»." : "");
}

// ---- changing words

// How many more notes syllable g is sung over now.
function heldNotes(g) {
  const n = daw.map[g];
  if (n == null) return 0;
  let end = n;
  while (daw.sung.has(end + 1) && !daw.map.includes(end + 1)) end++;
  return end - n;
}

const WORD_KEYS = {
  back: () => shiftWords(-1), on: () => shiftWords(1),
  "hold-less": () => holdWord(-1), "hold-more": () => holdWord(1),
  lay() {
    const g = Math.min(...daw.sel);
    let n = daw.map[g];
    if (n == null) { const before = daw.map.slice(0, g).filter((m) => m != null).pop(); n = before == null ? 0 : before + 1; }
    if (n >= dawCount()) { dawMsg("Buradan sonra nota kalmadı."); return; }
    dawChange({ ...Placing.layFrom(daw.tl, daw.lyrics, padLayout(), g, n), lyrics: daw.lyrics });
    dawMsg(`«${sylText(g)}» yerinde kaldı; devamı buradan yeniden dizildi.`);
  },
  spell: () => spellPicked(),
  walk: () => walkTo({ g: Math.min(...daw.sel, ...(daw.sel.size ? [] : [0])), n: null }),
};
function shiftWords(by) {
  moveDawSelection(by);
  hearSyllable(Math.min(...daw.sel));
}
// The last picked syllable's hold (with "Devamı" the first word's).
function holdWord(by) {
  const first = Math.min(...daw.sel);
  const g = Math.max(...(daw.selMode === "rest" ? Align.wordOf(daw.sylls, first) : daw.sel));
  const out = Placing.hold(padLayout(), g, by, heldNotes(g), dawCount(), phraseZones());
  if (typeof out === "string") { dawMsg(out); return; }
  dawChange({ map: out.map, melisma: out.melisma, lyrics: daw.lyrics });
  dawMsg(`«${sylText(g)}» ${out.melisma[g] + 1} notada söyleniyor${out.pushed ? `; ${out.pushed} hece ${by > 0 ? "ileri" : "geri"} kaydı` : ""}.`);
}

// The letters of the picked word (or syllable) in a small field over it.
function spellPicked() {
  const first = daw.sel.has(daw.anchor) ? daw.anchor : Math.min(...daw.sel);   // of a line, the word it was picked by
  const gs = daw.selMode === "syllable" ? [first] : Align.wordOf(daw.sylls, first);
  const block = daw.els.sylls.get(gs[0]) || $("daw-tray");
  if (gs.length === 1) { editDawSyllable(gs[0], block); return; }
  askText(block, gs.map(sylText).join(""), (text) => {
    const [a, z] = [daw.sylls[gs[0]].from, daw.sylls[gs[gs.length - 1]].to];
    const lyrics = daw.lyrics.slice(0, a) + text + daw.lyrics.slice(z);
    daw.sel.clear();
    dawChange(relay({ lyrics: daw.lyrics, map: daw.map, melisma: daw.melisma }, lyrics));
    const g = Math.min(gs[0], daw.sylls.length - 1);
    if (g >= 0) pickSyllable(g);
    dawMsg("Söz düzeltildi.");
  });
}

// ---- laying the words note by note

function walkSelect() {
  const item = daw.tl.vocal[daw.walk.n];
  daw.note = item ? { voice: "vocal", bar: item.bar, k: item.k } : null;
  daw.sel = new Set([daw.walk.g]);
}
function walkTo({ g, n }) {
  if (!daw.sylls.length || !dawCount()) return;
  if (n == null) n = daw.map[g];
  if (n == null) { const before = daw.map.slice(0, g).filter((m) => m != null).pop(); n = before == null ? 0 : before + 1; }
  if (g >= daw.sylls.length || n >= dawCount()) {
    const done = g >= daw.sylls.length;
    daw.walk = null;
    daw.note = null;
    daw.sel = new Set(clickUnit(Math.min(g, daw.sylls.length) - 1 >= 0 ? Math.min(g, daw.sylls.length) - 1 : 0));
    renderDaw();
    dawMsg(done ? "Bütün sözler dizildi. Baştan dinleyip kontrol et." : "Notalar bitti; kalan hecelere nota yok.");
    return;
  }
  Object.assign(daw, { walk: { g, n: Math.max(0, n) }, bars: null, tray: null, multi: false });
  daw.marked.clear();
  walkSelect();
  renderDaw();
  const note = daw.tl.vocal[daw.walk.n];
  if (!daw.playing) { dawSeek(note.t0); playPitch(note.midi); }
  scrollDawTo(note.t0);
}
function walkKey(kind) {
  const { g, n } = daw.walk;
  const out = Placing.walk[kind](padLayout(), g, n, dawCount(), phraseZones());
  if (!out) return;
  dawChange({ map: out.map, melisma: out.melisma, lyrics: daw.lyrics });
  walkTo(out);
}
const WALK_KEYS = {
  "walk-put": () => walkKey("put"), "walk-hold": () => walkKey("hold"), "walk-skip": () => walkKey("skip"),
  "walk-end"() { const { g } = daw.walk; pickSyllable(g); },
};

// ---- the keys

function padKey(name) {
  const mode = padMode();
  try {
    if (name === "play") { dawPlay(); return; }
    if (name === "undo") { $("daw-undo").click(); return; }
    if (daw.walk) {
      if (WALK_KEYS[name]) { WALK_KEYS[name](); return; }
      if (name === "left" || name === "right") { walkTo({ g: daw.walk.g, n: Math.min(dawCount() - 1, Math.max(0, daw.walk.n + (name === "right" ? 1 : -1))) }); return; }
    } else if (name === "left" || name === "right") {
      const by = name === "right" ? 1 : -1;
      if (mode === "word") stepSyllable(by); else stepNote(by);
      return;
    } else if (mode === "word" && (name === "up" || name === "down")) { stepLine(name === "down" ? 1 : -1); return; }
    if (WORD_KEYS[name]) { if (daw.sel.size || name === "walk") WORD_KEYS[name](); return; }
    if (!NOTE_KEYS[name]) return;
    const item = padItem();
    if (!item && !daw.marked.size) { if (mode !== "bars") stepNote(1); return; }
    if (item && item.midi == null && name !== "add") { dawMsg("Burası sus: «Ekle» ile nota koy."); return; }
    if (!scoreLocked()) NOTE_KEYS[name](item);
  } catch (error) { dawMsg(error.message); }
}

// A key held down repeats.
const PAD_REPEATS = new Set(["left", "right", "up", "down", "early", "late", "shorter", "longer", "back", "on"]);
let padHold = null;
const padRelease = () => { if (padHold) { clearTimeout(padHold.timer); clearInterval(padHold.again); } };
$("daw-pad").addEventListener("pointerdown", (event) => {
  const key = event.target.closest("[data-key]");
  padRelease();
  padHold = null;
  if (!key || event.button || !PAD_REPEATS.has(key.dataset.key)) return;
  const hold = padHold = { repeated: false };
  hold.timer = setTimeout(() => {
    hold.repeated = true;
    hold.again = setInterval(() => padKey(key.dataset.key), 140);
  }, 420);
});
window.addEventListener("pointerup", padRelease);
window.addEventListener("pointercancel", padRelease);
$("daw-pad").addEventListener("contextmenu", (event) => { if (event.target.closest("button")) event.preventDefault(); });
$("daw-pad").addEventListener("click", (event) => {
  const key = event.target.closest("[data-key]");
  const repeated = padHold && padHold.repeated;
  padHold = null;
  if (!key || (repeated && event.detail)) return;
  padKey(key.dataset.key);
  if (!$("daw").querySelector(".daw-edit")) $("daw-scroll").focus({ preventScroll: true });   // Space plays, not this key again
});
$("daw-msg").addEventListener("click", () => $("daw-msg").classList.toggle("open"));
$("daw-compare").addEventListener("click", () => dawMsg($("daw-compare").title));

$("pad-multi").addEventListener("click", () => {
  daw.multi = !daw.multi;
  const item = padItem();
  if (daw.multi && item && item.midi != null) daw.marked.add(noteKey(item));
  if (daw.multi) daw.note = null; else daw.marked.clear();
  renderDaw();
  dawMsg(daw.multi ? "Seçmek istediğin notalara dokun ya da → ile genişlet; sonra Birleştir, Sil, Erken/Geç …" : "");
});
$("pad-ripple").addEventListener("click", () => {
  daw.ripple = !daw.ripple;
  localStorage.setItem("yue.dawRipple", daw.ripple ? "1" : "0");
  renderDawBar();
});
function setUnit(mode) {
  daw.selMode = mode;
  if (daw.sel.size && !daw.walk) { daw.sel = new Set(clickUnit(Math.min(...daw.sel))); refreshDawSelection(); } else renderDawBar();
}
for (const button of document.querySelectorAll("#daw-selmode [data-mode]")) button.addEventListener("click", () => setUnit(button.dataset.mode));

// ---- the keyboard

$("daw").addEventListener("keydown", (event) => {
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(event.target.tagName)) return;
  const mod = event.metaKey || event.ctrlKey, key = event.key.toLowerCase();
  const does = (run) => { event.preventDefault(); run(); };
  if (event.key === " ") { does(dawPlay); return; }
  if (mod && key === "z") { does(() => $("daw-undo").click()); return; }
  if (daw.ask && (event.key === "Enter" || event.key === "Escape")) {
    does(() => {
      const choice = daw.ask.find((c) => c.key === event.key);
      closeAskDaw();
      if (choice) choice.run();
    });
    return;
  }
  if (event.key === "Escape" && document.querySelector(".daw-menu, .daw-more:not(.hidden)")) { does(() => { closeDawMenu(); closeMenus(); }); return; }
  if (mod && !event.shiftKey && !event.altKey) {
    const item = padItem(), notes = daw.marked.size || (item && item.midi != null);
    if (key === "c" && notes) does(copyDawNotes);
    else if (key === "x" && notes) does(() => deleteDawNotes(true));
    else if (key === "v") does(pasteDawNotes);
    return;
  }
  if (mod) return;
  if (daw.marked.size && /^Arrow/.test(event.key)) {
    does(() => {
      const fine = event.altKey ? 1 : stepUnits();
      if (event.key === "ArrowLeft") moveMarked(-fine, 0);
      else if (event.key === "ArrowRight") moveMarked(fine, 0);
      else moveMarked(0, (event.key === "ArrowUp" ? 1 : -1) * (event.shiftKey ? 12 : 1));
    });
    return;
  }
  if (event.key === "Escape" && (daw.walk || daw.sel.size || daw.marked.size || daw.tray != null || daw.note || daw.bars || daw.trackOpen != null)) {
    does(() => {
      closeTrackEditor();
      Object.assign(daw, { tray: null, note: null, bars: null, walk: null, multi: false });
      daw.sel.clear();
      daw.marked.clear();
      renderDaw();
    });
    return;
  }
  const mode = padMode(), word = mode === "word" || mode === "walk";
  if (event.key === "Enter" && event.target.closest("button")) return;   // the button is pressed
  const item = padItem();
  if (!word && item && item.midi != null && "dfi".includes(key)) {
    does(() => (key === "i" ? insertDawBefore(item) : shiftDawFrom(item, key === "f" ? stepUnits() : -stepUnits())));
    return;
  }
  if (key === "w") { const all = ["syllable", "word", "line", "rest"]; does(() => setUnit(all[(all.indexOf(daw.selMode) + 1) % 4])); return; }
  if (key === "t" && daw.sylls.length) { does(() => padKey("walk")); return; }
  if (mode === "word" && (event.key === "Delete" || event.key === "Backspace")) { does(deleteDawSelection); return; }
  const alt = event.altKey, name = {
    arrowleft: alt ? (word ? "back" : "early") : "left", arrowright: alt ? (word ? "on" : "late") : "right",
    arrowup: event.shiftKey && !word ? "octave-up" : "up", arrowdown: event.shiftKey && !word ? "octave-down" : "down",
    a: word ? "hold-more" : "longer", "+": word ? "hold-more" : "longer", "=": word ? "hold-more" : "longer",
    s: word ? "hold-less" : "shorter", "-": word ? "hold-less" : "shorter",
    ...(mode === "walk" ? { enter: "walk-put", u: "walk-hold", x: "walk-skip", backspace: "undo" }
      : word ? { enter: "spell" } : { j: "join", b: "split", n: "add", delete: "delete", backspace: "delete" }),
  }[key];
  if (name) does(() => padKey(name));
});
