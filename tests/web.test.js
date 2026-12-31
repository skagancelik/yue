// Tests for the browser's score logic (no browser needed): node tests/web.test.js
"use strict";
const assert = require("assert");
global.ScoreModel = require("../web/score-model.js");
global.LyricsLayout = require("../web/lyrics-layout.js");
global.Timeline = require("../web/timeline.js");
global.Align = require("../web/align.js");
global.Placing = require("../web/placing.js");
global.Voicing = require("../web/voicing.js");
global.Arrange = require("../web/arrange.js");
const Midi = require("../web/midi.js");

// A SheetSage2-like score: a hummed two-bar intro in Vocal (Ins empty), a four-bar verse, a
// four-bar chorus and a two-bar outro played by Ins. 4/4, L:1/32 (32 units a bar), 96 BPM.
const ABC = `X:1
T:
M:4/4
L:1/32
Q:1/4=96
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:C
% intro
V: Vocal
c8d8e8z8|g16e16|
V: Ins
Z2|
% verse
V: Vocal
c8c8d8e8|f8e8d8z8|e8e8f8g8|a16g8z8|
V: Ins
Z4|
% chorus
V: Vocal
c'8b8a8g8|a8g8f8z8|e8f8g8a8|g24z8|
V: Ins
Z4|
% outro
V: Vocal
Z2|
V: Ins
c16G16|C32|
`;

const LYRICS = `[Verse]
Gel gör be-ni aş-kın
Ne yap-tı bil-mez-sin

[Chorus]
Sev-dim se-ni de-li gi-bi
Gel ar-tık`.replace(/-/g, "");

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("phrases cut at rests and section starts", () => {
  const tl = Timeline.build(ABC);
  const ps = Align.phrases(tl);
  assert.deepStrictEqual(ps.map((p) => p.notes.length), [3, 2, 7, 6, 7, 5]);
  assert.deepStrictEqual(ps.map((p) => p.name), ["intro", null, "verse", null, "chorus", null]);
});

test("autoAlign puts each lyric section on its score section and skips the hummed intro", () => {
  const tl = Timeline.build(ABC);
  const map = Align.autoAlign(tl, LYRICS);
  const sylls = LyricsLayout.allSyllables(LYRICS);
  assert.strictEqual(map.length, sylls.length);
  assert.ok(map.every((n) => n != null), "every syllable on a note");
  // The first verse syllable on the first verse note (note 5: the intro has 5 notes).
  assert.strictEqual(map[0], 5);
  const chorusStart = sylls.findIndex((s) => s.section === 1);
  assert.strictEqual(tl.vocal[map[chorusStart]].bar, 6, "chorus starts on bar 7");
  assert.strictEqual(LyricsLayout.checkMap(map, tl.vocal.length), null);
});

test("flow lays a word from the drop note and pushes what is in the way", () => {
  const map = [0, 1, 2, 3, 4, 5];
  const out = Align.flow(map, [1, 2], 3, 10);
  assert.deepStrictEqual(out.map, [0, 3, 4, 5, 6, 7]);
  assert.strictEqual(out.pushed, 3);
  const left = Align.flow(map, [4], 1, 10);
  assert.deepStrictEqual(left.map, [null, null, null, 0, 1, 5], "earlier ones pushed left, off the start");
  assert.strictEqual(left.lost, 3);
  const keep = Align.flow([0, 2, 2, 5], [0, 1, 2], 1, 10, true);
  assert.deepStrictEqual(keep.map, [1, 3, 3, 5], "keepShape keeps distances and the shared note");
  assert.strictEqual(typeof Align.flow(map, [5], 12, 10), "string");
});

test("wordOf finds the syllables of one word", () => {
  const sylls = LyricsLayout.allSyllables("[Verse]\nsevdim seni");
  assert.deepStrictEqual(sylls.map((s) => s.text), ["sev", "dim", "se", "ni"]);
  assert.deepStrictEqual(Align.wordOf(sylls, 1), [0, 1]);
  assert.deepStrictEqual(Align.wordOf(sylls, 2), [2, 3]);
});

test("compile: unsung intro goes to Ins, sections follow the lyrics, style gets tracks and tempo", () => {
  const tl = Timeline.build(ABC);
  const map = Align.autoAlign(tl, LYRICS);
  const tracks = [
    { instrument: "strings", feel: ["energetic"], bars: [[6, 9]], text: "", lead: false },
    { instrument: "piano", feel: ["soft"], bars: null, text: "", lead: false },
  ];
  const out = Arrange.compile({ abc: ABC, lyrics: LYRICS, map, tracks, style: "Turkish pop, male vocal" });
  const model = ScoreModel.parse(out.abc);
  const runs = ScoreModel.sections(model);
  assert.deepStrictEqual(runs.map((r) => [r.label, r.sung]), [["intro", false], ["verse", true], ["chorus", true], ["outro", false]]);
  assert.strictEqual(model.bars[0].vocal, "Z");
  assert.strictEqual(model.bars[0].ins, "c8d8e8z8", "the hummed intro is played");
  // The hummed intro and the outro are played: the style says so, the lyrics tag them with no words.
  assert.strictEqual(out.style, "Turkish pop, male vocal, energetic strings in the chorus, soft piano, instrumental intro and outro with the melody on a lead instrument, 96 BPM");
  assert.ok(out.lyrics.startsWith("[Intro]\n\n[Verse]\n") && out.lyrics.endsWith("\n\n[Outro]"), out.lyrics);
  // A style that already says instrumental parts gets nothing more.
  const own = Arrange.compile({ abc: ABC, lyrics: LYRICS, map, style: "pop, instrumental intro on saz" });
  assert.strictEqual(own.style, "Turkish, pop, instrumental intro on saz, 96 BPM");
  // The syllables stay on the same notes (by time) in the compiled score.
  const tl2 = Timeline.build(out.abc);
  const again = Timeline.mapFromOnsets(tl2, out.at);
  assert.strictEqual(again.filter((n) => n != null).length, map.length);
  assert.ok(out.report.some((r) => /enstrümana verildi/.test(r.text)));
  // The style names its language already: nothing is put in front of it.
  assert.strictEqual(out.language, null);
  assert.ok(!out.report.some((r) => /Stile dil eklendi/.test(r.text)));
});

test("compile takes the sections from the timeline: the score's names, not the lyrics' tags", () => {
  // The lyrics are tagged the other way round; what counts is where their syllables are sung.
  const lyrics = "[Nakarat]\nsevdim seni deli gibi gel artık\n\n[Kıta]\ngel gör beni aşkın";
  const map = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 18, 19, 20, 21, 22, 23];
  const out = Arrange.compile({ abc: ABC, lyrics, map, tracks: [], style: "pop" });
  assert.deepStrictEqual(out.structure.map((r) => [r.label, r.from, r.to, r.sung]),
    [["intro", 0, 1, false], ["verse", 2, 5, true], ["chorus", 6, 7, true], ["outro", 8, 11, false]]);
  assert.strictEqual(out.lyrics, "[Intro]\n\n[Verse]\nsevdim seni deli gibi gel artık\n\n[Chorus]\ngel gör beni aşkın\n\n[Outro]");
});

test("compile groups the lyrics by where they are sung: line breaks and untagged lyrics, loose syllables", () => {
  // No tags; one line runs from the verse into the chorus; "sin" is on no note (goes with "mez").
  const lyrics = "gel gör be-ni aşkın ne yaptı bil\nmezsin sev dim";
  const sylls = LyricsLayout.allSyllables(lyrics);
  assert.strictEqual(sylls.length, 14);
  const map = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, null, 18, 19];
  const out = Arrange.compile({ abc: ABC, lyrics, map, tracks: [], style: "pop" });
  // Lines as typed: the breath after "ne" would leave "yaptı bil" (3 syllables) alone, so the line
  // is not cut there; "be-ni" written to place syllables goes as the word "beni".
  assert.strictEqual(out.lyrics, "[Intro]\n\n[Verse]\ngel gör beni aşkın ne yaptı bil\nmezsin\n\n[Chorus]\nsev dim\n\n[Outro]");
  // A score without section names: the sung bars are a verse, the bars around them intro and outro.
  const bare = ABC.replace(/^% \w+\n/gm, "");
  const plain = Arrange.compile({ abc: bare, lyrics, map: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18], tracks: [], style: "pop" });
  assert.deepStrictEqual(plain.structure.map((r) => [r.label, r.from, r.to]), [["intro", 0, 1], ["verse", 2, 6], ["outro", 7, 11]]);
});

test("chords: kept apart from the notes, written back where they start, carried by edits and pastes", () => {
  const abc = 'X:1\nL:1/8\nM:4/4\nK:C\n% verse\nV: Vocal\n"C"c4"Am"d4|"F"Z|e8|\nV: Ins\nZ3|\n';
  const model = ScoreModel.parse(abc);
  assert.deepStrictEqual(model.bars.map((b) => [b.vocal, b.chords.map((c) => `${c.at}:${c.name}`)]),
    [["c4d4", ["0:C", "4:Am"]], ["Z", ["0:F"]], ["e8", []]]);
  assert.strictEqual(ScoreModel.serialize(model).text, abc.replace('"F"Z|', '"F"z8|'), "a chord on a full-bar rest is not compressed");
  // A chord inside a note splits it with a tie; inside a rest it splits the rest; reading it back gives the same.
  const split = { ...model, bars: model.bars.map((b, i) => (i === 2 ? { ...b, chords: [{ at: 2, name: "G7" }] } : i === 1 ? { ...b, chords: [{ at: 6, name: "C" }] } : b)) };
  const text = ScoreModel.serialize(split).text;
  assert.ok(text.includes('|z6"C"z2|e2-"G7"e6|'), text);
  const back = ScoreModel.parse(text);
  assert.deepStrictEqual(back.bars.map((b) => b.chords), split.bars.map((b) => b.chords));
  assert.deepStrictEqual(ScoreModel.voiceLine(back, "vocal").notes.map((n) => n.dur), [4, 4, 8], "the tied parts are one note");
  // Note edits keep the bar's chords.
  const edited = ScoreModel.editNote(model, "vocal", { bar: 0, note: 1 }, "pitch", { semitones: 2 }).model;
  assert.deepStrictEqual(edited.bars[0].chords, model.bars[0].chords);
  // A paste moves the chords after it on with the music and brings the clip's chords along.
  const clip = ScoreModel.clipNotes(model, { vocal: [4] });
  assert.deepStrictEqual(clip.chords, [{ off: 0, name: "Am" }]);
  const pasted = ScoreModel.pasteNotes(model, 8, clip).model;
  assert.deepStrictEqual(ScoreModel.chordLine(pasted), [{ u: 0, name: "C" }, { u: 4, name: "Am" }, { u: 8, name: "Am" }, { u: 12, name: "F" }]);
  // Sent with the chords: mode full; without: they are left out and the mode is melody.
  const withChords = Arrange.compile({ abc, lyrics: "", map: [], style: "pop" });
  assert.strictEqual(withChords.cot, "full");
  assert.ok(withChords.abc.includes('"C"c4"Am"d4|'));
  const free = Arrange.compile({ abc, lyrics: "", map: [], style: "pop", chords: false });
  assert.strictEqual(free.cot, "melody");
  assert.ok(!free.abc.includes('"'), free.abc);
  assert.strictEqual(Arrange.compile({ abc: ABC, lyrics: "", map: [], style: "pop" }).cot, "melody", "a score without chords is melody");
});

test("borrowChords puts another extraction's chords into an edited score by time, notes untouched", () => {
  const mine = "X:1\nL:1/8\nM:4/4\nQ:1/4=120\nK:C\n% verse\nV: Vocal\nc2d2e2f2|g8|a8|\nV: Ins\nZ3|\n";
  // The newer extraction: a pickup bar more at the start (4 units = 1 s at 120 bpm), its own notes.
  // Its note unit is a sixteenth (mine an eighth), so the same moment is twice as many units there.
  const newer = 'X:1\nL:1/16\nM:2/4\nQ:1/4=120\nK:C\nV: Vocal\nZ|"C"e4e4|"Am"d8|"F"c6"G"c2|z8|"Dm"c8|z8|z8|"E"c8|\nV: Ins\nZ9|\n';
  const out = Arrange.borrowChords(mine, newer);
  const model = ScoreModel.parse(out.abc);
  // Times: C at 1 s → my unit 4, Am 2 s → 8, F 3 s → 12, G 3.75 s → 15, Dm 5 s → 20; E at 8 s is past my end.
  assert.deepStrictEqual(ScoreModel.chordLine(model), [{ u: 4, name: "C" }, { u: 8, name: "Am" }, { u: 12, name: "F" }, { u: 15, name: "G" }, { u: 20, name: "Dm" }]);
  assert.strictEqual(out.count, 5);
  assert.strictEqual(out.dropped, 1);
  assert.deepStrictEqual(ScoreModel.voiceLine(model, "vocal").notes, ScoreModel.voiceLine(ScoreModel.parse(mine), "vocal").notes, "the notes stay");
});

test("evenMeter makes the smaller change: a short odd bar cut from a held note, a long one filled", () => {
  const head = 'X:1\nM:4/4\nL:1/8\nQ:1/4=120\nK:C\n';
  // A 3/8 bar after a note held over two bars with no rest: cut from the held note, not 5/8 added.
  const short = ScoreModel.parse(head + 'V: Vocal\nc4d4|e8-|\nV: Ins\nZ2|\nV: Vocal\nM:3/8\ne3|\nV: Ins\nM:3/8\nZ|\nV: Vocal\nM:4/4\nf4g4|\nV: Ins\nM:4/4\nZ|\n');
  const s = ScoreModel.evenMeter(short).model;
  const notes = ScoreModel.voiceLine(s, "vocal").notes;
  assert.deepStrictEqual(notes.map((n) => [n.u0, n.dur]), [[0, 4], [4, 4], [8, 8], [16, 4], [20, 4]]);
  // A 3/4 bar: a quarter of rest added, not three quarters cut.
  const long = ScoreModel.parse(head + 'V: Vocal\nc4d4|\nV: Ins\nZ|\nV: Vocal\nM:3/4\ne4z2|\nV: Ins\nM:3/4\nZ|\nV: Vocal\nM:4/4\nf4g4|\nV: Ins\nM:4/4\nZ|\n');
  const l = ScoreModel.voiceLine(ScoreModel.evenMeter(long).model, "vocal").notes;
  assert.deepStrictEqual(l.map((n) => [n.u0, n.dur]), [[0, 4], [4, 4], [8, 4], [16, 4], [20, 4]]);
});

test("tidy puts a phrase back on the beat and folds a lone 2/4 bar away, keeping every note", () => {
  const abc = "X:1\nL:1/32\nM:4/4\nQ:1/4=120\nK:C\n% verse\nV: Vocal\nF8E8F8z8|z2F8E8F8z6|Z|\nV: Ins\nZ3|\n"
    + "% chorus\nV: Vocal\nM:2/4\nc8d8|\nV: Ins\nM:2/4\nZ|\nV: Vocal\nM:4/4\n\"C\"e32|\nV: Ins\nM:4/4\nZ|\n";
  const model = ScoreModel.parse(abc);
  assert.deepStrictEqual(ScoreModel.gridCheck(model), { offGrid: 3, notes: 9, meterChanges: 1 });
  const done = ScoreModel.tidy(model);
  assert.strictEqual(done.fixed, 1);
  const out = ScoreModel.parse(ScoreModel.serialize(done.model).text);
  assert.deepStrictEqual(ScoreModel.gridCheck(out), { offGrid: 0, notes: 9, meterChanges: 0 });
  // The second phrase has the first one's rhythm again; the 2/4 bar's half bar of silence before it is cut.
  assert.deepStrictEqual(ScoreModel.voiceLine(out, "vocal").notes.map((n) => [n.u0, n.dur]),
    [[0, 8], [8, 8], [16, 8], [32, 8], [40, 8], [48, 8], [80, 8], [88, 8], [96, 32]]);
  assert.strictEqual(out.bars.length, 4);
  assert.deepStrictEqual(out.bars.map((b) => b.labels.join()), ["verse", "", "chorus", ""]);
  assert.deepStrictEqual(ScoreModel.chordLine(out), [{ u: 96, name: "C" }]);
  assert.deepStrictEqual(done.barMap, [0, 1, 2, 2, 3]);
  // A tidy score is left as it is.
  assert.strictEqual(ScoreModel.tidy(out).moved, 0);
  // Sixteenths inside a phrase go to the eighths next to them, in order.
  const run = ScoreModel.parse("X:1\nL:1/32\nM:4/4\nK:C\nV: Vocal\nc6d4e6z16|\nV: Ins\nZ|\n");
  const runOut = ScoreModel.tidy(run).model;
  assert.deepStrictEqual(ScoreModel.voiceLine(runOut, "vocal").notes.map((n) => [n.u0, n.dur]), [[0, 4], [4, 4], [8, 8]]);
});

test("instrumentalVersion sends no words: the vocal melody goes to the instrument over the same chords", () => {
  const abc = "X:1\nL:1/8\nM:4/4\nQ:1/4=100\nK:C\n% verse\nV: Vocal\n\"C\"c2d2e2f2|\"G\"g4z4|\nV: Ins\nz4c'4|e4g4|\n";
  const compiled = Arrange.compile({ abc, lyrics: "[Verse]\nbir iki üç dört beş", style: "Turkish, warm male vocal, soft piano, 100 BPM", options: { fit: false } });
  const out = Arrange.instrumentalVersion(compiled);
  const model = ScoreModel.parse(out.abc);
  assert.strictEqual(ScoreModel.voiceLine(model, "vocal").notes.length, 0);
  // Every vocal note now in Ins; Ins keeps its own only where the vocal was silent.
  assert.deepStrictEqual(ScoreModel.voiceLine(model, "ins").notes.map((n) => [n.u0, n.dur]), [[0, 2], [2, 2], [4, 2], [6, 2], [8, 4], [12, 4]]);
  assert.deepStrictEqual(ScoreModel.chordLine(model).map((c) => `${c.u}:${c.name}`), ["0:C", "8:G"]);
  assert.strictEqual(out.lyrics, "[Verse]");
  assert.ok(!/vocal/i.test(out.style.replace("no vocals", "")) && /^Instrumental, no vocals, Turkish, soft piano/.test(out.style), out.style);
  assert.strictEqual(out.cot, "full");
  assert.ok(out.instrumental);
  // "Turkish" was the user's own word: it stays, and compile added none.
  assert.strictEqual(compiled.language, null);
  assert.strictEqual(compiled.style, "Turkish, warm male vocal, soft piano, 100 BPM");
});

test("compile puts the lyrics' language at the head of a style that names none (YuE2 wants it there)", () => {
  const abc = "X:1\nL:1/8\nM:4/4\nQ:1/4=100\nK:C\n% verse\nV: Vocal\n\"C\"c2d2e2f2|\"G\"g4z4|\nV: Ins\nz4c'4|e4g4|\n";
  const said = (out) => out.report.filter((r) => /^Stile dil eklendi/.test(r.text));
  // (a) Turkish lyrics, a style without a language: "Turkish, " leads, and the report says so.
  const tr = Arrange.compile({ abc, lyrics: "[Verse]\nbir iki üç dört beş", style: "warm male vocal, soft piano" });
  assert.strictEqual(tr.style, "Turkish, warm male vocal, soft piano, 100 BPM");
  assert.strictEqual(tr.language, "Turkish");
  assert.deepStrictEqual(said(tr).map((r) => [r.kind, r.text]), [["ok", "Stile dil eklendi: Turkish (YuE2 dili stilde bekliyor)."]]);
  // An empty style gets the language and the tempo.
  assert.strictEqual(Arrange.compile({ abc, lyrics: "[Verse]\nşu üç", style: "" }).style, "Turkish, 100 BPM");
  // (b) A style that names a language, in any case, in English or Turkish, is left alone.
  for (const style of ["English pop, soft piano", "pop sung in ENGLISH", "türkçe pop", "İngilizce rock", "TÜRKÇE arabesk"]) {
    const out = Arrange.compile({ abc, lyrics: "[Verse]\nbir iki üç dört beş", style });
    assert.ok(out.style.startsWith(style) && !said(out).length && out.language === null, `${style} → ${out.style}`);
  }
  // (c) Lyrics without a Turkish letter (the section tags do not count), or no lyrics: nothing added.
  for (const lyrics of ["[Verse]\nhello my love", "[Kıta]\nhello my love", ""]) {
    const out = Arrange.compile({ abc, lyrics, style: "pop" });
    assert.ok(out.style === "pop, 100 BPM" && !said(out).length, `${JSON.stringify(lyrics)} → ${out.style}`);
  }
  // (d) The instrumental version sends no words: the added language goes, the rest stays.
  const inst = Arrange.instrumentalVersion(tr);
  assert.strictEqual(inst.style, "Instrumental, no vocals, soft piano, 100 BPM, expressive lead instrument plays the melody");
  assert.ok(!said(inst).length && inst.language === null);
  // (e) options.language = false turns it off.
  const off = Arrange.compile({ abc, lyrics: "[Verse]\nbir iki üç dört beş", style: "pop", options: { language: false } });
  assert.ok(off.style === "pop, 100 BPM" && !said(off).length && off.language === null, off.style);
});

test("suggestChords harmonizes a melody in its key, from the notes alone", () => {
  const score = (key, vocal) => `X:1\nL:1/8\nM:4/4\nQ:1/4=100\nK:${key}\n% verse\nV: Vocal\n${vocal}\nV: Ins\n${"z8|".repeat(vocal.split("|").length - 1)}\n`;
  const names = (abc) => ScoreModel.chordLine(ScoreModel.parse(abc)).map((c) => `${c.u}:${c.name}`).join(" ");
  const c = Arrange.suggestChords(score("C", "c2e2g2e2|f2a2c'2a2|g2b2d'2b2|c'8|"));
  assert.strictEqual(c.key, "C");
  assert.strictEqual(names(c.abc), "0:C 8:F 16:G 24:C");
  // Written with Eb's signature, but the melody circles F, A♭ and C: the key is F minor, spelled with flats.
  const fm = Arrange.suggestChords(score("Eb", "F2A2c2A2|F2A2c2f2|G2B2d2B2|e2c2A2F2|F2A2c2A2|F8|"));
  assert.strictEqual(fm.key, "Fm");
  const used = new Set(ScoreModel.chordLine(ScoreModel.parse(fm.abc)).map((x) => x.name));
  assert.ok(used.has("Fm") && [...used].every((n) => ["Fm", "Ab", "Bbm", "C", "Cm", "Db", "Eb"].includes(n)), [...used].join(","));
  assert.ok(names(fm.abc).startsWith("0:Fm") && names(fm.abc).endsWith(":Fm"), names(fm.abc));
  // The notes are untouched.
  assert.deepStrictEqual(ScoreModel.voiceLine(ScoreModel.parse(c.abc), "vocal").notes.length, 13);
});

test("scopeText names sections and bars", () => {
  const model = ScoreModel.parse(ABC);
  const runs = ScoreModel.sections(model);
  assert.strictEqual(Arrange.scopeText([[0, 1], [10, 11]], runs, 12), "in the intro and the outro");
  assert.strictEqual(Arrange.scopeText([[3, 3]], runs, 12), "in bar 4");
  assert.strictEqual(Arrange.scopeText([[0, 11]], runs, 12), "");
  assert.strictEqual(Arrange.trackPhrase({ instrument: "saxophone", feel: [], lead: true, bars: [[10, 11]], text: "breathy" }, runs, 12),
    "saxophone playing the main melody breathy in the outro");
});

test("compile hands the hum after the last syllable to the instrument note by note, ties included", () => {
  // One verse line of three syllables; the phrase goes on humming for two more bars, tied over.
  const abc = ABC.replace("% chorus\nV: Vocal\nc'8b8a8g8|a8g8f8z8|e8f8g8a8|g24z8|", "% chorus\nV: Vocal\nc'8b8a8g8|a8g8f8g8-|g8f8e8d8|c24z8|");
  const lyrics = "[Verse]\nGel gör beni aşkın\nNe yaptı bilmezsin\n\n[Chorus]\nSev dim se";
  const tl = Timeline.build(abc);
  const map = Align.autoAlign(tl, lyrics);
  const out = Arrange.compile({ abc, lyrics, map, tracks: [], style: "pop" });
  const model = ScoreModel.parse(out.abc);
  // "se" keeps a short melisma (bar 7 and the start of bar 8); the hum after it, tied over the
  // barline, goes to Ins with all its parts, and the outro starts where the singing ends.
  assert.strictEqual(model.bars[6].vocal, "c'8b8a8g8");
  assert.strictEqual(model.bars[7].vocal, "a8g8z16");
  assert.strictEqual(model.bars[7].ins, "z16f8g8-");
  assert.strictEqual(model.bars[8].vocal, "Z");
  assert.strictEqual(model.bars[8].ins, "g8f8e8d8");
  assert.deepStrictEqual(model.bars[8].labels, ["outro"]);
  const sung = ScoreModel.sections(model).filter((r) => r.sung).map((r) => r.label);
  assert.deepStrictEqual(sung, ["verse", "chorus"]);
  assert.ok(out.report.some((r) => /söylenen notaların yanındaki/.test(r.text)));
});

test("fitLine: a repeated pitch starts a syllable, a passing note carries one, two share a long note", () => {
  // L:1/32: e8 e8 d4 c4 | B16 A16 — six notes.
  const abc = "X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=90\nV: Vocal clef=treble name=\"Vocal Melody\" snm=\"Vocal\"\nV: Ins clef=treble name=\"Ins Melody\" snm=\"Inst.\"\nK:C\n% verse\nV: Vocal\ne8e8d4c4z8|B16A16|\nV: Ins\nZ2|\n";
  const tl = Timeline.build(abc);
  const fit = (text) => {
    const sylls = LyricsLayout.allSyllables(text);
    return Align.fitLine(tl, sylls, sylls.map((_, g) => g), Align.phrases(tl).map((p) => p.notes));
  };
  // Five syllables on six notes: the short passing c (after d) carries "la", the repeated e does not.
  assert.deepStrictEqual(fit("sak la dım kal bim").notes, [0, 1, 2, 4, 5]);
  // Seven syllables: two share the long last note, not a short one.
  assert.deepStrictEqual(fit("sak la dım kal bim de ki").notes, [0, 1, 2, 3, 4, 5, 5]);
});

test("autoAlign lets a breath fall between words, not inside one", () => {
  // Two phrases of three notes; the line has six syllables in words of 2 + 1 + 3.
  const abc = "X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=90\nV: Vocal clef=treble name=\"Vocal Melody\" snm=\"Vocal\"\nV: Ins clef=treble name=\"Ins Melody\" snm=\"Inst.\"\nK:C\n% verse\nV: Vocal\nc8d8e8z8|e8d8c8z8|\nV: Ins\nZ2|\n";
  const tl = Timeline.build(abc);
  const map = Align.autoAlign(tl, "[Verse]\nbana dön gönlüme");
  // "ba-na dön" on the first phrase, "gön-lü-me" on the second.
  assert.deepStrictEqual(map, [0, 1, 2, 3, 4, 5]);
});

test("compile writes one syllable per note: a shared note split, a hum the instrument cannot take silenced, lines as typed", () => {
  // Verse: one line of 5 syllables on 4 notes (the long last one shared), then a hum over a busy Ins.
  const abc = "X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=90\nV: Vocal clef=treble name=\"Vocal Melody\" snm=\"Vocal\"\nV: Ins clef=treble name=\"Ins Melody\" snm=\"Inst.\"\nK:C\n% verse\nV: Vocal\nc8d8e8g8|z8c8d8e8|z8f8e8d8|g8a8b8c'8|\nV: Ins\nZ3|C8D8E8F8|\n";
  // Typed in two lines; sung in three phrases, "re" and "sin" on one note.
  const lyrics = "[Verse]\nGel gö re\nsin bak bak sev da lar";
  const map = [0, 1, 3, 3, 4, 5, 6, 7, 8];
  const out = Arrange.compile({ abc, lyrics, map, tracks: [], style: "pop" });
  const model = ScoreModel.parse(out.abc);
  // The shared g8 went to "re" and "sin": g4 g4.
  assert.strictEqual(model.bars[0].vocal, "c8d8e8g4g4");
  // Lines as typed: the breaths inside the second line would cut off pieces under four syllables.
  assert.strictEqual(out.lyrics, "[Verse]\nGel gö re\nsin bak bak sev da lar");
  // "lar" is held over up to three notes within a bar; the hum after that, while Ins plays, is
  // rests, not notes YuE2 would put words on.
  assert.strictEqual(model.bars[3].vocal, "g8a8z16");
  assert.ok(out.report.some((r) => /ikiye bölündü/.test(r.text)));
  assert.ok(out.report.some((r) => /susturuldu/.test(r.text)));
});

test("fromRecording: one step from a sung recording, the lyrics' tags name the sections and a hummed interlude is played", () => {
  // The user's recording as SheetSage2 heard it: everything after the intro called "verse"; a
  // verse line, a two-bar hum (the interlude he sings in place of the instrument), a chorus line.
  const abc = `X:1
T:
M:4/4
L:1/32
Q:1/4=96
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:C
% intro
V: Vocal
Z|
V: Ins
c32|
% verse
V: Vocal
c8c8d8e8|f8e8d8z8|e8f8g8a8|g8f8e8z8|
V: Ins
Z4|
V: Vocal
c'8b8a8g8|a8g8f8z8|
V: Ins
Z2|
`;
  const lyrics = "[Intro]\n\n[Verse]\nGel gör beni aşkın\n\n[Interlude]\n\n[Nakarat]\nSevdim seni deli";
  const out = Arrange.fromRecording({ abc, lyrics, style: "pop" });
  const structure = out.structure.map((r) => `${r.label}:${r.from}-${r.to}${r.sung ? "*" : ""}`).join(" ");
  assert.strictEqual(structure, "intro:0-0 verse:1-2* interlude:3-4 chorus:5-6*");
  // The hum is the instrument's now; the words stay off it.
  const model = ScoreModel.parse(out.abc);
  assert.deepStrictEqual([model.bars[3].vocal, model.bars[4].vocal], ["Z", "Z"]);
  assert.strictEqual(model.bars[4].ins, "g8f8e8z8");
  assert.strictEqual(out.lyrics, "[Intro]\n\n[Verse]\nGel gör beni aşkın\n\n[Interlude]\n\n[Chorus]\nSevdim seni deli");
  assert.strictEqual(out.cot, "melody");
  // Without the [Interlude] tag the same words still find their phrases here (the tags only help).
  assert.ok(Align.lyricLines(lyrics).lines[1].gap);
  // [Instrumental] works the same: the part before is the intro, the one between an interlude.
  const inst = Arrange.fromRecording({ abc, lyrics: "[Instrumental]\n\n[Verse 1]\nGel gör beni aşkın\n\n[Instrumental]\n\n[Chorus]\nSevdim seni deli", style: "pop" });
  assert.strictEqual(inst.structure.map((r) => r.label).join(" "), "intro verse interlude chorus");
  assert.strictEqual(inst.lyrics, "[Intro]\n\n[Verse]\nGel gör beni aşkın\n\n[Interlude]\n\n[Chorus]\nSevdim seni deli");
});

test("fromRecording with only tags is an instrumental: one meter, the melody on the instrument, the chords kept", () => {
  // A transcription as it comes: a lone 3/8 bar, an off-beat start, chords, the melody in Vocal.
  const abc = 'X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=129\nV: Vocal clef=treble name="Vocal Melody" snm="Vocal"\nV: Ins clef=treble name="Ins Melody" snm="Inst."\nK:Bbm\n% chorus\n'
    + 'V: Vocal\n"Bbm"F,8C4C8=G,4-G,4B,4-|"Gbmaj7"B,8z4F,4G,4=E,4G,8|\nV: Ins\nZ2|\nV: Vocal\nM:3/8\n"Bbm"B,4z8|\nV: Ins\nM:3/8\nZ|\nV: Vocal\nM:4/4\n"Fm"C8z4=G,4A,4G,4G,4F,4|"Bbm"B,32|\nV: Ins\nM:4/4\nZ2|\n';
  const out = Arrange.forModel(Arrange.fromRecording({ abc, lyrics: "[Instrumental]", style: "Acoustic Guitar, Strings", model: "ace" }), "ace");
  const model = ScoreModel.parse(out.abc);
  assert.deepStrictEqual(ScoreModel.voiceLine(model, "vocal").notes, []);
  assert.strictEqual(ScoreModel.voiceLine(model, "ins").notes.length, 17);
  assert.deepStrictEqual(ScoreModel.gridCheck(model).meterChanges, 0);
  assert.deepStrictEqual(ScoreModel.chordLine(model).map((c) => c.name), ["Bbm", "Gbmaj7", "Bbm", "Fm", "Bbm"]);
  assert.strictEqual(out.cot, "full");
  assert.strictEqual(out.lyrics, "[Instrumental]");
  assert.ok(/^Instrumental, no vocals, Acoustic Guitar, Strings, 129 BPM/.test(out.style), out.style);
});

test("worker/prepare.js prints the request YuE2 gets from a recording's score and the lyrics", () => {
  const fs = require("fs"), os = require("os"), path = require("path"), { execFileSync } = require("child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prepare-"));
  fs.writeFileSync(path.join(dir, "in.abc"), ABC);
  fs.writeFileSync(path.join(dir, "req.json"), JSON.stringify({ lyrics: LYRICS, style: "pop" }));
  const out = JSON.parse(execFileSync("node", [path.join(__dirname, "../worker/prepare.js"), path.join(dir, "in.abc"), path.join(dir, "req.json")], { encoding: "utf8" }));
  assert.ok(/^\[Intro\]\n\n\[Verse\]\nGel gör beni aşkın/.test(out.lyrics), out.lyrics);
  assert.ok(out.abc.includes("% verse") && out.style.startsWith("Turkish, pop"));
  assert.ok(Array.isArray(out.report));
});

test("editNote place: a new note inside a rest, at a pitch", () => {
  const model = ScoreModel.parse(ABC);
  // Intro bar 1 ends with a rest (z8): put a 4-unit c (MIDI 72) 4 units into it.
  const out = ScoreModel.editNote(model, "vocal", { bar: 0, note: 3 }, "place", { offset: 4, dur: 4, midi: 72 });
  assert.strictEqual(out.model.bars[0].vocal, "c8d8e8z4c4");   // c = MIDI 72 in this dialect
  assert.deepStrictEqual(out.sel, { bar: 0, note: 4 });
  // A rest written in two parts (z4z for 5) is still one item, so sel finds the new note.
  const odd = ScoreModel.editNote(model, "vocal", { bar: 0, note: 3 }, "place", { offset: 5, dur: 2, midi: 72 });
  assert.strictEqual(odd.model.bars[0].vocal, "c8d8e8z4zc2z");
  const picked = ScoreModel.voiceNotes(ScoreModel.parse(ScoreModel.serialize(odd.model).text), "vocal")[0].notes[odd.sel.note];
  assert.ok(!picked.rest && picked.midi === 72, "sel is the new note after reading the score again");
  assert.throws(() => ScoreModel.editNote(model, "vocal", { bar: 0, note: 0 }, "place", { midi: 72 }), /zaten nota/);
  // In an empty bar of the other voice.
  const ins = ScoreModel.editNote(model, "ins", { bar: 0, note: 0 }, "place", { offset: 8, dur: 8, midi: 60 });
  assert.strictEqual(ins.model.bars[0].ins, "z8C8z16");
});

test("editNote longer goes over the barline into a rest, tied", () => {
  const abc = ABC.replace("c8c8d8e8|f8e8d8z8|", "c8c8d8e8|z8e8d8f8|");
  const model = ScoreModel.parse(abc);
  // Verse bar 1 ends on e8; bar 2 starts with a rest.
  const out = ScoreModel.editNote(model, "vocal", { bar: 2, note: 3 }, "longer", { step: 4 });
  assert.strictEqual(out.model.bars[2].vocal, "c8c8d8e8-");
  assert.strictEqual(out.model.bars[3].vocal, "e4z4e8d8f8");
  const tl = Timeline.fromModel(out.model);
  const held = tl.vocal.find((n) => n.bar === 2 && n.k === 3);
  assert.strictEqual(held.u1 - held.u0, 12, "one held note of 8 + 4 units");
  assert.throws(() => ScoreModel.editNote(out.model, "vocal", { bar: 3, note: 4 }, "longer", { step: 4 }), /notayla başlıyor/);
});

test("moveNote: a note slides into silence, over a barline tied, never onto another note", () => {
  const model = ScoreModel.parse(ABC);
  const out = ScoreModel.moveNote(model, "vocal", 16, 24, 76);   // intro e8 to the end of bar 1
  assert.strictEqual(out.model.bars[0].vocal, "c8d8z8e8");
  assert.deepStrictEqual(out.sel, { bar: 0, note: 3 });
  const up = ScoreModel.moveNote(model, "vocal", 16, 20, 77);    // and a semitone up
  assert.strictEqual(up.model.bars[0].vocal, "c8d8z4f8z4");
  assert.throws(() => ScoreModel.moveNote(model, "vocal", 8, 12, 74), /başka nota/);
  const abc = ABC.replace("c8c8d8e8|f8e8d8z8|", "c8c8d8e8|z8e8d8f8|");
  const tied = ScoreModel.moveNote(ScoreModel.parse(abc), "vocal", 88, 92, 76);
  assert.strictEqual(tied.model.bars[2].vocal, "c8c8d8z4e4-");
  assert.strictEqual(tied.model.bars[3].vocal, "e4z4e8d8f8");
  // The held note moves back as one note.
  const back = ScoreModel.moveNote(tied.model, "vocal", 92, 88, 76);
  assert.strictEqual(back.model.bars[2].vocal, "c8c8d8e8");
  assert.strictEqual(back.model.bars[3].vocal, "z8e8d8f8");
});

test("shiftFrom, resizeNote and insertBefore keep every note and move what follows", () => {
  const model = ScoreModel.parse(ABC);
  // Intro: c8d8e8z8|g16e16| at units 0, 8, 16, 32, 48.
  const later = ScoreModel.shiftFrom(model, "vocal", 8, 4);
  assert.strictEqual(later.model.bars[0].vocal, "c8z4d8e8z4");
  assert.strictEqual(later.model.bars[1].vocal, "z4g16e12-", "everything after moves too");
  assert.strictEqual(later.model.bars[2].vocal, "e4c8c8d8e4-");
  assert.deepStrictEqual(later.sel, { bar: 0, note: 2 });
  assert.throws(() => ScoreModel.shiftFrom(model, "vocal", 8, -4), /Önceki notaya/);
  // Right edge longer, rippling: d8 becomes d12, e and the rest move 4 on; nothing is cut.
  const longer = ScoreModel.resizeNote(model, "vocal", 8, 8, 20, "ripple");
  assert.strictEqual(longer.model.bars[0].vocal, "c8d12e8z4");
  assert.deepStrictEqual(longer.sel, { voice: "vocal", bar: 0, note: 1 });
  // Shorter, rippling back.
  const shorter = ScoreModel.resizeNote(model, "vocal", 8, 8, 12, "ripple");
  assert.strictEqual(shorter.model.bars[0].vocal, "c8d4e8z8g4-");
  // Left edge onto the note before, rippling: the note grows and it and the rest move on.
  const left = ScoreModel.resizeNote(model, "vocal", 8, 4, 16, "ripple");
  assert.strictEqual(left.model.bars[0].vocal, "c8d12e8z4");
  // Overlap: the note goes to Ins, sounding together with e.
  const both = ScoreModel.resizeNote(model, "vocal", 8, 8, 24, "overlap");
  assert.strictEqual(both.model.bars[0].vocal, "c8z8e8z8");
  assert.strictEqual(both.model.bars[0].ins, "z8d16z8");
  assert.deepStrictEqual(both.sel, { voice: "ins", bar: 0, note: 1 });
  assert.throws(() => ScoreModel.resizeNote(model, "vocal", 8, 8, 24, "plain"), /üst üste/);
  // Pushed past the end: a bar is added.
  const pushed = ScoreModel.shiftFrom(model, "vocal", 0, 32 * 15);
  assert.strictEqual(pushed.model.bars.length, 25);
  assert.strictEqual(pushed.model.bars[24].vocal, "g24z8");
  // Bars before the change keep their text.
  assert.strictEqual(ScoreModel.shiftFrom(model, "vocal", 48, 4).model.bars[0].vocal, "c8d8e8z8");
  // A new note in front of d, which moves on.
  const added = ScoreModel.insertBefore(model, "vocal", 8, 4, 79);
  assert.strictEqual(added.model.bars[0].vocal, "c8g4d8e8z4");
  assert.deepStrictEqual(added.sel, { bar: 0, note: 1 });
});

test("removeNotes, clipNotes and pasteNotes: delete, copy and paste making room", () => {
  const model = ScoreModel.parse(ABC);
  // Intro: c8d8e8z8|g16e16| at units 0, 8, 16, 32, 48.
  const gone = ScoreModel.removeNotes(model, "vocal", [8, 16]);
  assert.strictEqual(gone.bars[0].vocal, "c8z24");
  assert.strictEqual(gone.bars[1].vocal, "g16e16", "the rest stays where it was");
  const clip = ScoreModel.clipNotes(model, { vocal: [8, 16] });
  assert.deepStrictEqual(clip, { length: 16, vocal: [{ off: 0, dur: 8, midi: 74 }, { off: 8, dur: 8, midi: 76 }], ins: [], chords: [] });
  // Pasted inside c (unit 4): the clip goes in front of it, everything (Ins too) moves 16 on.
  const pasted = ScoreModel.pasteNotes(model, 4, clip);
  assert.strictEqual(pasted.at, 0);
  assert.strictEqual(pasted.model.bars[0].vocal, "d8e8c8d8");
  assert.strictEqual(pasted.model.bars[1].vocal, "e8z8g16");
  const insBefore = ScoreModel.voiceLine(model, "ins").notes, insAfter = ScoreModel.voiceLine(pasted.model, "ins").notes;
  assert.deepStrictEqual(insAfter.map((n) => n.u0), insBefore.map((n) => n.u0 + 16));
  assert.strictEqual(pasted.model.bars.length, model.bars.length + 1, "a bar added at the end for what was pushed past it");
  // Across voices: a clip keeps the distance between its Vocal and Ins notes.
  const both = ScoreModel.clipNotes(model, { vocal: [0], ins: [ScoreModel.voiceLine(model, "ins").notes[0].u0] });
  assert.ok(both.length > 32 && both.vocal.length === 1 && both.ins.length === 1 && both.ins[0].off > 0);
  assert.strictEqual(ScoreModel.clipNotes(model, { vocal: [3] }), null);
});

test("removeSpan takes silence out and pulls what follows back", () => {
  const model = ScoreModel.parse(`X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=96\nV: Vocal\nV: Ins\nK:C\n% intro\nV: Vocal\nc8d8z16|Z2|\nV: Ins\nZ3|\n% verse\nV: Vocal\nz16e16|z8g24|\nV: Ins\nZ2|`);
  const vocal = (m) => m.bars.map((b) => b.vocal);
  // Two empty bars between the sections: the verse moves back two bars with its label.
  const bars = ScoreModel.removeSpan(model, 32, 96);
  assert.deepStrictEqual(vocal(bars.model), ["c8d8z16", "z16e16", "z8g24"]);
  assert.deepStrictEqual(bars.model.bars.map((b) => b.labels), [["intro"], ["verse"], []]);
  assert.deepStrictEqual(bars.barMap, [0, 1, 1, 1, 2]);
  // Less than a bar: the notes after it come earlier by that much, across the bar lines.
  const short = ScoreModel.removeSpan(model, 16, 32);
  assert.strictEqual(short.model.bars[3].vocal, "e16z8g8-");
  assert.throws(() => ScoreModel.removeSpan(model, 8, 32), /nota var/);
});

test("insertSyllables puts pasted lyrics where their notes went; retag makes syllables a section", () => {
  const lyrics = "[Verse]\nbir iki üç\ndört beş\n[Chorus]\naltı yedi";   // 10 syllables on notes 0-9
  const map = [...Array(10).keys()];
  const shifted = (from, by) => map.map((m) => (m >= from ? m + by : m));
  // Inside a line, in front of the note it went before.
  let out = LyricsLayout.insertSyllables(lyrics, shifted(3, 2), "gelir", [3, 4]);
  assert.strictEqual(out.lyrics, "[Verse]\nbir iki gelir üç\ndört beş\n[Chorus]\naltı yedi");
  assert.deepStrictEqual(out.map, [...Array(12).keys()]);
  // Between two sections: at the end of the one before.
  out = LyricsLayout.insertSyllables(lyrics, shifted(6, 2), "gelir", [6, 7]);
  assert.strictEqual(out.lyrics, "[Verse]\nbir iki üç\ndört beş\ngelir\n[Chorus]\naltı yedi");
  // At the start of a line: a line of its own.
  out = LyricsLayout.insertSyllables(lyrics, shifted(4, 1), "son", [4]);
  assert.strictEqual(out.lyrics, "[Verse]\nbir iki üç\nson\ndört beş\n[Chorus]\naltı yedi");

  assert.strictEqual(LyricsLayout.retag(lyrics, 4, 7, "Bridge"), "[Verse]\nbir iki üç\n[Bridge]\ndört beş\naltı\n[Chorus]\nyedi");
  assert.strictEqual(LyricsLayout.retag(lyrics, 3, 5, "Chorus"), "[Verse]\nbir iki\n[Chorus]\nüç\ndört beş\naltı yedi", "joins the chorus after it");
  assert.strictEqual(LyricsLayout.retag(lyrics, 6, 7, "Verse"), "[Verse]\nbir iki üç\ndört beş\naltı\n[Chorus]\nyedi", "joins the verse before it");
  assert.strictEqual(LyricsLayout.retag(lyrics, 0, 9, "Bridge"), "[Bridge]\nbir iki üç\ndört beş\naltı yedi");
  assert.strictEqual(LyricsLayout.retag(lyrics, 1, 1, "Bridge"), "[Verse]\nbir\n[Bridge]\niki\n[Verse]\nüç\ndört beş\n[Chorus]\naltı yedi", "widened to the whole word");
  for (const [a, b] of [[4, 7], [3, 5], [0, 9], [1, 1]]) assert.strictEqual(LyricsLayout.allSyllables(LyricsLayout.retag(lyrics, a, b, "X")).length, 10);
});

test("moveNotes moves picked notes in time and pitch and overwrites what they land on", () => {
  const model = ScoreModel.parse(ABC);
  // Intro: c8d8e8z8|g16e16| at units 0, 8, 16, 32, 48.
  const later = ScoreModel.moveNotes(model, { vocal: [0, 8] }, 4);
  assert.strictEqual(later.model.bars[0].vocal, "z4c8d8e4z8", "e is cut where d now ends");
  assert.strictEqual(later.overwritten, 1);
  const up = ScoreModel.moveNotes(model, { vocal: [8] }, 0, 2);
  assert.strictEqual(up.model.bars[0].vocal, "c8e8e8z8");
  assert.strictEqual(up.overwritten, 0);
  const over = ScoreModel.moveNotes(model, { vocal: [16] }, -8);
  assert.strictEqual(over.model.bars[0].vocal, "c8e8z16", "d is gone under e");
  const tail = ScoreModel.moveNotes(model, { vocal: [16] }, -4);
  assert.strictEqual(tail.model.bars[0].vocal, "c8d4e8z12", "d keeps the part before e");
  assert.throws(() => ScoreModel.moveNotes(model, { vocal: [0] }, -1), /başından/);
});

test("plannedSections shows the sections compile will send: a pickup goes with its verse, unsung bars leave the chorus, a gap is an interlude", () => {
  const tl = Timeline.build(ABC), model = ScoreModel.parse(ABC);
  const lyrics = "[Verse]\nla la la la la la\n\n[Chorus]\nlo lo lo";
  // The verse starts on the intro's last bar (a pickup); the chorus is sung only in its first bar.
  const map = [4, 5, 6, 7, 8, 9, 18, 19, 20];
  const planned = Arrange.plannedSections(tl, model, lyrics, map).sections.map((r) => [r.label, r.from, r.to, r.sung]);
  assert.deepStrictEqual(planned, [["intro", 0, 0, false], ["verse", 1, 3, true], ["interlude", 4, 5, false], ["chorus", 6, 7, true], ["outro", 8, 11, false]]);
  const sent = Arrange.compile({ abc: ABC, lyrics, map, tracks: [], style: "pop" }).structure.map((r) => [r.label, r.from, r.to, r.sung]);
  assert.deepStrictEqual(planned, sent);
  assert.strictEqual(Arrange.plannedSections(tl, model, "", []), null, "no syllables");
  // Bars 7–8 renamed: the chorus left after them has nothing sung, so it is part of the outro.
  const renamed = ScoreModel.serialize(ScoreModel.setSection(model, 6, 7, "bridge")).text;
  assert.deepStrictEqual(Arrange.compile({ abc: renamed, lyrics, map, tracks: [], style: "pop" }).structure.map((r) => [r.label, r.from, r.to]),
    [["intro", 0, 0], ["verse", 1, 3], ["interlude", 4, 5], ["bridge", 6, 7], ["outro", 8, 11]]);
});

test("a melisma set in the timeline: the syllable is sung over that many notes, the rest is played", () => {
  const lyrics = "la la la la ah\nlo lo lo";
  const map = [5, 6, 7, 8, 9, 18, 19, 20];
  // Automatic: "ah" is held to the end of its phrase (two notes); bars 4–5 go to the instrument.
  const auto = ScoreModel.parse(Arrange.compile({ abc: ABC, lyrics, map, tracks: [], style: "pop" }).abc);
  assert.deepStrictEqual([auto.bars[4].vocal, auto.bars[4].ins], ["Z", "e8e8f8g8"]);
  // Set to four notes: over the bar line and the breath, into bar 5; the notes after it are played.
  const melisma = [null, null, null, null, 4, null, null, null];
  const out = Arrange.compile({ abc: ABC, lyrics, map, melisma, tracks: [], style: "pop" });
  const model = ScoreModel.parse(out.abc);
  // The repeated e8 e8 of the melisma is one held e16 (the syllable is not sung again); the
  // returned melisma counts the notes of the sent score.
  assert.deepStrictEqual([model.bars[4].vocal, model.bars[4].ins], ["e16z16", "z16f8g8"]);
  assert.strictEqual(model.bars[5].vocal, "Z");
  assert.strictEqual(out.melisma[4], 3);
  // Zero: only its own note; a melisma never reaches the next syllable's note.
  const none = Arrange.sungNotes(map, LyricsLayout.allSyllables(lyrics), Timeline.build(ABC), [null, null, null, null, 0, 9, null, null]);
  assert.deepStrictEqual([...none].sort((a, b) => a - b), [5, 6, 7, 8, 9, 18, 19, 20, 21, 22, 23]);
});

test("carryBySyllable keeps the values of the syllables a lyrics edit left as they were", () => {
  // sev dim se ni gel gör be ni → sev miş tim se ni gel gör be ni (one word retyped, a tag changed)
  const values = [1, null, 2, null, null, 3, null, 4];
  assert.deepStrictEqual(LyricsLayout.carryBySyllable("[Verse]\nsevdim seni\ngel gör beni", "[Chorus]\nsevmiştim seni\ngel gör beni", values),
    [1, null, null, 2, null, null, 3, null, 4]);
  assert.deepStrictEqual(LyricsLayout.carryBySyllable("a b c", "a x c", [1, 2, 3]), [1, 2, 3], "a corrected syllable keeps its value");
  assert.deepStrictEqual(LyricsLayout.carryBySyllable("a b", "a b c", [1, 2, 9]), [null, null, null], "values that do not fit the old lyrics");
});

test("carryLayout keeps the syllables on their notes when the lyrics are edited, new ones on empty notes", () => {
  // sev(0) dim(2) se(3) ni(4) gel(5); note 1 is held by "sev". "sevdim" becomes "sevmiştim".
  const out = LyricsLayout.carryLayout("sevdim seni gel", "sevmiştim seni gel", [0, 2, 3, 4, 5], 8);
  assert.deepStrictEqual(out, { map: [0, 1, 2, 3, 4, 5], kept: 4, placed: 2, loose: 0 });
  // A letter corrected: the same syllables on the same notes.
  assert.deepStrictEqual(LyricsLayout.carryLayout("sevdım seni", "sevdim seni", [0, 1, 2, 3], 4).map, [0, 1, 2, 3]);
  // No empty note where they are put in: the new syllables wait to be placed by hand.
  assert.deepStrictEqual(LyricsLayout.carryLayout("a b", "a x y b", [0, 1], 2), { map: [0, null, null, 1], kept: 2, placed: 0, loose: 2 });
  // Before the first syllable: the empty notes nearest to it. Syllables taken out free their notes.
  assert.deepStrictEqual(LyricsLayout.carryLayout("b c", "a b c", [3, 4], 5).map, [2, 3, 4]);
  assert.deepStrictEqual(LyricsLayout.carryLayout("a b c", "a c", [0, 1, 2], 3).map, [0, 2]);
  assert.strictEqual(LyricsLayout.carryLayout("a b", "x y z", [0, 1], 3), null, "nothing left: laid out anew");
});

test("MIDI out and back: notes, tempo, meter, syllables, chords and sections survive the round trip", () => {
  const abc = 'X:1\nL:1/16\nM:4/4\nQ:1/4=90\nK:G\n% verse\nV: Vocal\n"G"B4c4d8|"D"A16-|A4z12|\nV: Ins\nZ2|G,16|\n';
  const model = ScoreModel.parse(abc);
  const lyrics = "[Verse]\nmerhaba dünya";
  const syllables = LyricsLayout.allSyllables(lyrics);
  const bytes = Midi.fromScore(model, { syllables, map: [0, 1, 2, 3, null] });
  const midi = Midi.parse(bytes);
  assert.strictEqual(midi.ppq, 480);
  assert.strictEqual(Math.round(60e6 / midi.tempos[0].us), 90);
  assert.deepStrictEqual(midi.meters[0], { tick: 0, num: 4, den: 4 });
  assert.deepStrictEqual(midi.keys[0], { tick: 0, sharps: 1, minor: false });
  const vocal = midi.tracks.find((t) => t.name === "Vocal"), ins = midi.tracks.find((t) => t.name === "Ins");
  assert.deepStrictEqual(vocal.notes.map((n) => [n.tick, n.ticks, n.midi]), [[0, 480, 71], [480, 480, 72], [960, 960, 74], [1920, 2400, 69]], "the tied A is one note");
  assert.deepStrictEqual(ins.notes.map((n) => [n.tick, n.ticks, n.midi]), [[3840, 1920, 55]]);
  assert.deepStrictEqual(vocal.lyrics.map((l) => l.text), ["mer-", "ha-", "ba ", "dün-"]);
  assert.ok(vocal.markers.some((m) => m.text === "verse" && m.tick === 0) && vocal.markers.some((m) => m.text === "D" && m.tick === 1920));
  // Back in: a file on its own grid comes in by beats, the score's tempo becomes the file's.
  const back = Midi.intoScore('X:1\nL:1/8\nM:4/4\nQ:1/4=120\nK:C\nV: Vocal\nC8|\nV: Ins\nZ|\n', bytes);
  assert.strictEqual(back.mode, "beats");
  assert.strictEqual(back.bpm, 90);
  assert.strictEqual(back.track, "Vocal");
  const again = ScoreModel.parse(back.abc);
  assert.deepStrictEqual(ScoreModel.voiceLine(again, "vocal").notes.map((n) => [n.u0, n.dur, n.midi]), [[0, 2, 71], [2, 2, 72], [4, 4, 74], [8, 10, 69]]);
  assert.deepStrictEqual(ScoreModel.voiceLine(again, "ins").notes.map((n) => [n.u0, n.dur, n.midi]), [[16, 8, 55]]);
  assert.ok(again.header.includes("Q:1/4=90"));
});

// Sung notes as a voice model gives them: off the grid by a few tens of ms, with small gaps.
function sung(bpm, start, beats, jitter = 0.03) {
  const q = 60 / bpm;
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2 * jitter;
  return beats.map(([b, len, midi]) => ({ t0: start + b * q + rnd(), t1: start + (b + len) * q - 0.06 + rnd(), midi: midi + 0.2 }));
}
const TUNE = [[0, 1, 67], [1, 1, 69], [2, 2, 71], [4, 0.5, 72], [4.5, 0.5, 71], [5, 1, 69], [6, 2, 67], [8, 1, 64], [9, 1, 67],
  [10, 1.5, 69], [11.5, 0.5, 67], [12, 4, 64], [17, 1, 62], [18, 1, 64], [19, 1, 67], [20, 2, 69], [22, 2, 67], [24, 4, 62]];

test("sung notes in seconds get a tempo, a beat and a key of their own, every note on a sixteenth", () => {
  const out = Midi.toScore(sung(104, 1.37, TUNE));
  assert.strictEqual(out.bpm, 104);
  assert.strictEqual(out.key, "G");
  const notes = ScoreModel.voiceLine(ScoreModel.parse(out.abc), "vocal").notes;
  assert.strictEqual(notes.length, TUNE.length);
  // L:1/16: a beat is 4 units. Same rhythm as sung, short gaps inside a phrase held over, the rest (beat 16) kept.
  // A note before a rest may end a sixteenth early (the singer lets go before the beat).
  notes.forEach((n, k) => {
    const [b, len, midi] = TUNE[k], next = TUNE[k + 1];
    const held = next && next[0] - (b + len) < 0.5;
    const want = ((held ? next[0] : b + len) - b) * 4;
    assert.deepStrictEqual([n.u0 - notes[0].u0, n.midi], [b * 4, midi], `note ${k}`);
    assert.ok(held ? n.dur === want : Math.abs(n.dur - want) <= 1, `note ${k}: ${n.dur} units, want ${want}`);
  });
  assert.strictEqual(notes[0].u0 % 4, 0, "the first note on a beat");
  assert.deepStrictEqual(ScoreModel.gridCheck(ScoreModel.parse(out.abc)).offGrid, 0);
});

test("sung notes go on a template's grid: its tempo, chords and Ins stay, its melody found in the recording", () => {
  const template = 'X:1\nL:1/16\nM:4/4\nQ:1/4=104\nK:G\n% verse\nV: Vocal\n"G"G4A4B8|"C"c2B2A4G8|"Em"E4G4A6G2|"Em"E16|\nV: Ins\nZ3|z8D8|\n';
  // The same tune sung 0.8 s into the recording and a bit slower (1%).
  const notes = sung(104, 0, TUNE.slice(0, 12)).map((n) => ({ t0: n.t0 * 1.01 + 0.8, t1: n.t1 * 1.01 + 0.8, midi: n.midi }));
  const out = Midi.toScore(notes, { template });
  assert.strictEqual(out.report.mode, "template");
  assert.ok(Math.abs(out.report.shift - 0.8) < 0.05 && Math.abs(out.report.scale - 1.01) < 0.004, JSON.stringify(out.report));
  // Its Q: is the tempo the notes were put on (1% slower than the template's), not the template's.
  assert.strictEqual(out.bpm, 103);
  const model = ScoreModel.parse(out.abc);
  assert.deepStrictEqual(ScoreModel.chordLine(model).map((c) => c.name), ["G", "C", "Em", "Em"]);
  assert.deepStrictEqual(ScoreModel.voiceLine(model, "ins").notes.map((n) => [n.u0, n.dur]), [[56, 8]]);
  assert.deepStrictEqual(ScoreModel.voiceLine(model, "vocal").notes.slice(0, 4).map((n) => [n.u0, n.midi]), [[0, 67], [4, 69], [8, 71], [16, 72]]);
});

test("sung pitches: the singer's tuning comes off, a note sung toward the key is the key's", () => {
  // Sung 0.17 semitone flat throughout, in Bb minor; the Ab sung flatter still (G + 0.36).
  const notes = [[70, 1], [72, 1], [73, 2], [67.36, 1], [65, 1], [69, 1], [70, 2]].map(([m, d], k) => ({ t0: k, t1: k + d, midi: m - 0.17 }));
  const pitch = Midi.pitcher(notes, "Bbm");
  assert.deepStrictEqual(notes.map((n) => pitch(n.midi)), [70, 72, 73, 68, 65, 69, 70]);   // A (69) stays: the leading tone
  assert.ok(Math.abs(Midi.tuning(notes) + 0.17) < 0.06);
  // A chromatic note sung on its pitch stays.
  assert.strictEqual(Midi.pitcher([{ t0: 0, t1: 1, midi: 66 }, { t0: 1, t1: 2, midi: 67 }], "C")(66.05), 66);
  assert.deepStrictEqual([...Midi.keyScale("Eb")].sort((a, b) => a - b), [0, 2, 3, 5, 7, 8, 10]);
});

test("an unquantized MIDI file comes into the open score by time, on its grid", () => {
  // A file at 120 BPM whose notes are 30 ms late and early: not on its own grid.
  const ppq = 480, sec = (t) => Math.round(t * 2 * ppq);
  const notes = sung(100, 0.5, TUNE.slice(0, 8)).map((n) => ({ tick: sec(n.t0), ticks: sec(n.t1) - sec(n.t0), midi: Math.round(n.midi), vel: 90 }));
  const bytes = Midi.write({ ppq, bpm: 120, tracks: [{ name: "Piano", channel: 0, notes: [{ tick: 0, ticks: 100, midi: 40 }] }, { name: "Lead vocal", channel: 1, notes }] });
  const out = Midi.intoScore('X:1\nL:1/8\nM:4/4\nQ:1/4=100\nK:C\nV: Vocal\nZ4|\nV: Ins\nZ4|\n', bytes);
  assert.strictEqual(out.mode, "time");
  assert.strictEqual(out.track, "Lead vocal");
  assert.strictEqual(out.bpm, 100);
  const got = ScoreModel.voiceLine(ScoreModel.parse(out.abc), "vocal").notes;
  assert.deepStrictEqual(got.map((n) => n.midi), TUNE.slice(0, 8).map((n) => n[2]));
  assert.deepStrictEqual(got.map((n) => n.u0 - got[0].u0), [0, 2, 4, 8, 9, 10, 12, 16], "eighth-note units, the rhythm as played");
});

test("a broken MIDI file says so", () => {
  assert.throws(() => Midi.parse(new Uint8Array([1, 2, 3, 4])), /MIDI dosyası değil/);
});

test("forModel: ACE-Music gets the same score, no language at the head of its style, a length check", () => {
  const tl = Timeline.build(ABC);
  const map = Align.autoAlign(tl, LYRICS);
  const yue = Arrange.compile({ abc: ABC, lyrics: LYRICS, map, style: "pop, instrumental intro on saz" });
  assert.strictEqual(Arrange.forModel(yue, "yue2").style, yue.style);
  assert.strictEqual(Arrange.forModel(yue, "yue2").model, "yue2");
  const ace = Arrange.forModel(yue, "ace");
  assert.strictEqual(ace.model, "ace");
  assert.strictEqual(ace.abc, yue.abc, "the score goes as YuE2 gets it");
  assert.strictEqual(ace.lyrics, yue.lyrics);
  assert.strictEqual(ace.style, "pop, instrumental intro on saz, 96 BPM", "ACE-Music finds the language in the lyrics");
  assert.ok(!ace.report.some((r) => /YuE2|Stile dil eklendi/.test(r.text)), JSON.stringify(ace.report));
  assert.strictEqual(ace.textLength, ace.style.length + ace.lyrics.length);
  const long = Arrange.forModel({ ...yue, lyrics: "la ".repeat(1400) }, "ace");
  assert.ok(long.report.some((r) => r.kind === "warn" && /4096/.test(r.text)));
  // An instrumental goes with its section tags only: ACE-Music reads that as [Instrumental].
  const inst = Arrange.forModel(Arrange.instrumentalVersion(yue), "ace");
  assert.ok(/^Instrumental, no vocals/.test(inst.style) && inst.lyrics.split("\n").every((l) => !l || /^\[.*\]$/.test(l)));
});

test("a written line is cut at a breath only when both halves keep four syllables", () => {
  // One typed line of eight syllables, sung as two phrases of four.
  const abc = "X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=90\nV: Vocal clef=treble name=\"Vocal Melody\" snm=\"Vocal\"\nV: Ins clef=treble name=\"Ins Melody\" snm=\"Inst.\"\nK:C\n% verse\nV: Vocal\nc8d8e8f8|z8g8a8b8|\nV: Ins\nZ2|\n";
  const lyrics = "[Verse]\nbu ge ce sen bi zim ol dun";
  const out = Arrange.compile({ abc, lyrics, map: [0, 1, 2, 3, 4, 5, 6, 7], tracks: [], style: "pop" });
  assert.strictEqual(out.lyrics, "[Verse]\nbu ge ce sen\nbi zim ol dun");
  // For ACE-Music the line goes as typed.
  const ace = Arrange.compile({ abc, lyrics, map: [0, 1, 2, 3, 4, 5, 6, 7], tracks: [], style: "pop", options: { phraseLines: false } });
  assert.strictEqual(ace.lyrics, "[Verse]\nbu ge ce sen bi zim ol dun");
});

test("the style's BPM sets the score's tempo, keeping a half-time score half-time", () => {
  const abc = ABC.replace("Q:1/4=96", "Q:1/4=125");
  const lyrics = "[Verse]\nsev dim";
  const tempoOf = (out) => out.abc.match(/^Q:(.*)$/m)[1];
  // A 72 BPM ballad written in quarters at 125: 144 is the same feel, written the same way.
  const slow = Arrange.compile({ abc, lyrics, map: [2, 3], tracks: [], style: "slow ballad, 72 BPM" });
  assert.strictEqual(tempoOf(slow), "1/4=144");
  assert.ok(slow.report.some((r) => /125 → 144/.test(r.text)));
  assert.strictEqual(tempoOf(Arrange.compile({ abc, lyrics, map: [2, 3], tracks: [], style: "pop, 118 BPM" })), "1/4=118");
  // Close enough, or no BPM in the style: the score's own tempo stays.
  assert.strictEqual(tempoOf(Arrange.compile({ abc, lyrics, map: [2, 3], tracks: [], style: "pop, 124 bpm" })), "1/4=125");
  assert.strictEqual(tempoOf(Arrange.compile({ abc, lyrics, map: [2, 3], tracks: [], style: "pop" })), "1/4=125");
});

// A recording made up, in steps of `step` seconds: a voice at the given pitch, with a hiss (noise)
// burst in the steps marked "w" (words) and none in those marked "h" (hummed), "-" silent. 16 kHz.
function fakeRecording(plan, midi, step) {
  const rate = 16000, per = Math.round(step * rate), out = new Float32Array(plan.length * per);
  let seed = 7;
  const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (let s = 0; s < plan.length; s++) {
    if (plan[s] === "-") continue;
    const f = 440 * 2 ** ((midi[s] - 69) / 12);
    for (let i = 0; i < per; i++) {
      const k = s * per + i, t = k / rate;
      out[k] = 0.3 * Math.sin(2 * Math.PI * f * t) + 0.1 * Math.sin(4 * Math.PI * f * t);
      // A consonant: 60 ms of noise at the start of every step, the voice stopped under it.
      if (plan[s] === "w" && i < 960) out[k] = 0.6 * noise();
    }
  }
  return { samples: out, rate };
}

test("Voicing hears hummed stretches apart from words, on a score whose seconds drift", () => {
  // 8 bars of 2 seconds (120 BPM, 4/4) of quarter notes climbing and falling; bars 3–6 hummed.
  const pitches = [60, 64, 62, 67, 65, 69, 59, 62];
  const bars = pitches.map((p) => [p, p + 2, p + 4, p + 1]);
  const name = (m) => ["C", "^C", "D", "^D", "E", "F", "^F", "G", "^G", "A", "^A", "B"][m % 12] + (m >= 72 ? "'" : "");
  const abc = "X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=120\nV: Vocal clef=treble name=\"Vocal Melody\" snm=\"Vocal\"\nV: Ins clef=treble name=\"Ins Melody\" snm=\"Inst.\"\nK:C\n% verse\nV: Vocal\n"
    + bars.map((b) => b.map((m) => name(m) + "8").join("")).join("|") + "|\nV: Ins\nZ8|\n";
  const tl = Timeline.fromModel(ScoreModel.parse(abc));
  assert.strictEqual(tl.vocal.length, 32);
  // The recording starts half a second later and runs 2% slower than the score says.
  const plan = [], midi = [], step = 0.1, scale = 1.02, offset = 0.5;
  for (let s = 0; s < 180; s++) {
    const t = (s * step + step / 2 - offset) / scale, q = Math.floor(t / 0.5), bar = Math.floor(q / 4);
    plan.push(t < 0 || bar > 7 ? "-" : bar >= 2 && bar <= 5 ? "h" : (s % 4 === 0 ? "w" : "h"));
    midi.push(bars[Math.max(0, Math.min(7, bar))][Math.max(0, q) % 4]);
  }
  const { samples, rate } = fakeRecording(plan, midi, step);
  const frames = Voicing.frames(samples, rate);
  const fit = Voicing.fit(frames, tl);
  assert.ok(fit && Math.abs(fit.scale - scale) < 0.01 && Math.abs(fit.offset - offset) < 0.1, JSON.stringify(fit));
  const hummed = Voicing.hummedNotes(frames, tl);
  const byBar = [0, 1, 2, 3, 4, 5, 6, 7].map((b) => tl.vocal.filter((n) => n.bar === b).every((n) => hummed[n.number]));
  assert.deepStrictEqual(byBar, [false, false, true, true, true, true, false, false]);
});

test("autoAlign leaves the hummed phrases out, unless a line has no hissing letters", () => {
  // Six one-bar phrases; the recording hums the third and fourth.
  const abc = "X:1\nT:\nM:4/4\nL:1/32\nQ:1/4=120\nV: Vocal clef=treble name=\"Vocal Melody\" snm=\"Vocal\"\nV: Ins clef=treble name=\"Ins Melody\" snm=\"Inst.\"\nK:C\n% verse\nV: Vocal\nc8d8e8z8|c8d8e8z8|c8d8e8z8|c8d8e8z8|c8d8e8z8|c8d8e8z8|\nV: Ins\nZ6|\n";
  const tl = Timeline.fromModel(ScoreModel.parse(abc));
  const hummed = tl.vocal.map((n) => n.bar === 2 || n.bar === 3);
  const lyrics = "[Verse]\nses siz se\nsus kaç sat\n\n[Chorus]\nsis tes küs\nset sek sıç";
  const barOf = (map) => map.filter((_, g) => g % 3 === 0).map((n) => tl.vocal[n].bar);
  assert.deepStrictEqual(barOf(Align.autoAlign(tl, lyrics, { hummed })), [0, 1, 4, 5]);
  // Without the recording the lines fill the phrases in order.
  assert.deepStrictEqual(barOf(Align.autoAlign(tl, lyrics)), [0, 1, 2, 3]);
});

test("a take gets a file type the studio takes, a readable length and a name", () => {
  const Recorder = require("../web/recorder.js");
  // Chrome without AAC records webm; iPhones record mp4 and answer with their own codec string.
  assert.strictEqual(Recorder.pickFormat((t) => t.includes("webm")), "audio/webm;codecs=opus");
  assert.strictEqual(Recorder.pickFormat(() => false), "");
  assert.strictEqual(Recorder.extension("audio/mp4; codecs=mp4a.40.2"), "m4a");
  assert.strictEqual(Recorder.extension("audio/webm;codecs=opus"), "webm");
  assert.strictEqual(Recorder.extension(""), "webm");
  assert.strictEqual(Recorder.baseType("audio/webm;codecs=opus"), "audio/webm");
  assert.deepStrictEqual([0, 59.9, 61, 3661].map(Recorder.clock), ["0:00", "0:59", "1:01", "1:01:01"]);
  const at = new Date(2026, 11, 26, 9, 5);
  assert.strictEqual(Recorder.defaultName(at), "Beste 26 Aralık 09:05");
  assert.strictEqual(Recorder.defaultName(at, "Gitmek Zor"), "Gitmek Zor · 26 Aralık 09:05");
  assert.ok(Recorder.defaultName(at, "x".repeat(300)).length <= 200);
});

// ---- quick corrections (pad.js): ScoreModel's note keys and Placing

const line = (model) => ScoreModel.voiceLine(model, "vocal").notes.map((n) => [n.u0, n.dur, n.midi]);
const verseModel = () => ScoreModel.parse(ABC);   // vocal notes 0–4 in the intro, the verse from unit 64

test("nudgeNote moves one note, its neighbours keep touching and nothing else moves", () => {
  const model = verseModel(), before = line(model);
  // Note 6 (72–80) between two notes that touch it: only its start moves.
  const late = line(ScoreModel.nudgeNote(model, "vocal", 72, 4).model);
  assert.deepStrictEqual(late.slice(5, 8), [[64, 12, 72], [76, 4, 72], [80, 8, 74]]);
  assert.deepStrictEqual(late.slice(8), before.slice(8));
  const early = line(ScoreModel.nudgeNote(model, "vocal", 72, -4).model);
  assert.deepStrictEqual(early.slice(5, 8), [[64, 4, 72], [68, 12, 72], [80, 8, 74]]);
  // Too short to give up its start: it moves whole and the next one starts later.
  const cut = ScoreModel.splitNote(model, "vocal", 64).model;   // 64–68, 68–72
  assert.deepStrictEqual(line(ScoreModel.nudgeNote(cut, "vocal", 68, 4).model).slice(5, 9), [[64, 8, 72], [72, 4, 72], [76, 4, 72], [80, 8, 74]]);
  assert.throws(() => ScoreModel.nudgeNote(model, "vocal", 72, -8), /Önceki notaya/);
  assert.throws(() => ScoreModel.nudgeNote(model, "vocal", 0, -4), /başına/);
});

test("stretchNote trims the next note or leaves a rest", () => {
  const model = verseModel();
  const longer = ScoreModel.stretchNote(model, "vocal", 72, 4);
  assert.strictEqual(longer.trimmed, true);
  assert.deepStrictEqual(line(longer.model).slice(6, 8), [[72, 12, 72], [84, 4, 74]]);
  const shorter = ScoreModel.stretchNote(model, "vocal", 72, -4);
  assert.deepStrictEqual(line(shorter.model).slice(6, 8), [[72, 4, 72], [80, 8, 74]]);
  assert.throws(() => ScoreModel.stretchNote(model, "vocal", 72, 8), /birleştir/);
});

test("lengthStep halves a note no longer than the step, down to a sixteenth", () => {
  const model = verseModel(), sixteenth = Number(model.header.find((l) => l.startsWith("L:")).split("/")[1]) / 16;
  const step = 2 * sixteenth;   // an eighth
  const by = (dur, d) => ScoreModel.lengthStep(model, dur * sixteenth, d) / sixteenth;
  assert.deepStrictEqual([by(4, -step), by(3, -step), by(2, -step), by(1, -step)], [-2, -2, -1, 0]);
  assert.deepStrictEqual([by(1, step), by(2, step)], [1, 2]);
});

test("compile keeps fast repeated notes: an intro's on the instrument, sung ones with a syllable each", () => {
  const abc = `X:1
T:
M:4/4
L:1/16
Q:1/4=110
V: Vocal
V: Ins
K:C
% intro
V: Vocal
cccdc2c2z8|
V: Ins
Z|
% verse
V: Vocal
eeffg4z8|
V: Ins
Z|
`;
  const lyrics = "[Intro]\n\n[Verse]\nda da di di dum";
  const onsets = (out, voice) => Timeline.build(out)[voice].map((n) => [n.u0, n.u1 - n.u0]);
  const all = Arrange.compile({ abc, lyrics, map: [6, 7, 8, 9, 10] });
  assert.deepStrictEqual(onsets(all.abc, "ins"), [[0, 1], [1, 1], [2, 1], [3, 1], [4, 2], [6, 2]]);
  assert.deepStrictEqual(onsets(all.abc, "vocal"), [[16, 1], [17, 1], [18, 1], [19, 1], [20, 4]]);
  // One syllable over two of them: one note.
  const held = Arrange.compile({ abc, lyrics: "[Intro]\n\n[Verse]\nda di di dum", map: [6, 8, 9, 10] });
  assert.deepStrictEqual(onsets(held.abc, "vocal"), [[16, 2], [18, 1], [19, 1], [20, 4]]);
});

test("joinNotes, splitNote and addAfter keep the rest of the melody", () => {
  const model = verseModel(), before = line(model);
  const joined = ScoreModel.joinNotes(model, "vocal", [64, 72]);
  assert.strictEqual(joined.gone, 1);
  assert.deepStrictEqual(line(joined.model)[5], [64, 16, 72]);
  assert.deepStrictEqual(line(joined.model).slice(6), before.slice(7));
  // Over a bar line it is held (tied) and still one note; one picked note takes the next.
  const over = ScoreModel.joinNotes(model, "vocal", [88]);
  assert.deepStrictEqual(line(over.model)[8], [88, 16, 76]);
  assert.deepStrictEqual(line(ScoreModel.parse(ScoreModel.serialize(over.model).text)), line(over.model));
  assert.deepStrictEqual(line(ScoreModel.splitNote(joined.model, "vocal", 64).model), before);
  assert.strictEqual(ScoreModel.addAfter(model, "vocal", 64, 4), null);
  const added = line(ScoreModel.addAfter(model, "vocal", 112, 4).model);
  assert.deepStrictEqual(added.slice(11, 13), [[112, 8, 74], [120, 4, 74]]);
});

test("a dropped note hands its syllable to the next free note of the phrase, else shares", () => {
  const none = (n) => new Array(n).fill(null);
  // Notes 0–4, syllables on 0 1 2, note 3 free: joining 0 and 1 pushes on into the free note.
  let out = Placing.dropNotes({ map: [0, 1, 2], melisma: none(3) }, 0, 1, 4, [0, 3]);
  assert.deepStrictEqual([out.map, out.moved, out.shared], [[0, 1, 2], 1, 0]);
  // No free note in the phrase (0–1 after the join): it shares the joined note; the next phrase stays.
  out = Placing.dropNotes({ map: [0, 1, 2, 3], melisma: none(4) }, 0, 1, 3, [0, 1]);
  assert.deepStrictEqual([out.map, out.shared], [[0, 0, 1, 2], 1]);
  // A deleted extra note at the phrase's end: its syllable stays with the one before it.
  out = Placing.dropNotes({ map: [0, 1, 2], melisma: none(3) }, 1, 1, 2, [0, 0], false);
  assert.deepStrictEqual(out.map, [0, 0, 1]);
  // The whole phrase went; a hold over a note that went gets shorter.
  out = Placing.dropNotes({ map: [0, 1], melisma: none(2) }, 0, 1, 1, null, false);
  assert.deepStrictEqual([out.map, out.loose], [[null, 0], 1]);
  assert.deepStrictEqual(Placing.dropNotes({ map: [0, 3], melisma: [2, null] }, 1, 1, 3, [0, 2], false).melisma, [1, null]);
});

test("a split note shares its two syllables out; a hold grows with a note inside it", () => {
  assert.deepStrictEqual(Placing.addNote({ map: [0, 0, 1], melisma: [null, null, null] }, 0, true).map, [0, 1, 2]);
  const out = Placing.addNote({ map: [0, 2], melisma: [1, null] }, 1, true);
  assert.deepStrictEqual(out, { map: [0, 3], melisma: [2, null] });
});

const oneZone = () => [0, 5];

test("a moved word pushes only inside its own phrase, sharing the last note there", () => {
  const zoneOf = (n) => (n < 4 ? [0, 3] : [4, 7]);
  const map = [0, 1, 2, 3, 4, 5];
  const out = Placing.move(map, [1, 2], 2, 8, zoneOf, true);
  assert.deepStrictEqual([out.map, out.pushed, out.shared], [[0, 2, 3, 3, 4, 5], 0, 1]);
  assert.deepStrictEqual(Placing.move([0, 1, 2, 4], [1], 2, 8, zoneOf).map, [0, 2, 3, 4]);
  assert.deepStrictEqual(Placing.move([4, 5, 6], [2], 4, 8, zoneOf).map, [4, 4, 4]);
  assert.strictEqual(typeof Placing.move(map, [0], -1, 8, zoneOf), "string");
});

test("holding a syllable longer pushes the ones after it only as far as needed", () => {
  const layout = { map: [0, 1, 2, 5], melisma: [null, null, null, null] };
  const out = Placing.hold(layout, 1, 1, 0, 6, oneZone);
  assert.deepStrictEqual([out.map, out.melisma], [[0, 1, 3, 5], [null, 1, null, null]]);
  assert.deepStrictEqual(Placing.hold(out, 1, -1, 1, 6, oneZone).map, layout.map);   // and back
  assert.strictEqual(typeof Placing.hold(layout, 1, -1, 0, 6, oneZone), "string");
  assert.strictEqual(typeof Placing.hold(layout, 3, 1, 0, 6, oneZone), "string");
});

test("laying again from a syllable keeps what is before it and starts on its note", () => {
  const tl = Timeline.build(ABC), map = Align.autoAlign(tl, LYRICS), none = map.map(() => null);
  const count = tl.vocal.length;
  // The second line put two notes later.
  const second = Align.lyricLines(LYRICS).lines[1].gs[0], n = map[second] + 1;
  const out = Placing.layFrom(tl, LYRICS, { map, melisma: none }, second, n).map;
  assert.deepStrictEqual(out.slice(0, second), map.slice(0, second));
  assert.strictEqual(out[second], n);
  const placed = out.filter((m) => m != null);
  assert.ok(placed.every((m, i) => m < count && (!i || m >= placed[i - 1])));
  // The chorus still finds its section.
  const chorus = Align.lyricLines(LYRICS).lines[2].gs[0];
  assert.strictEqual(out[chorus], map[chorus]);
});

test("lyrics still being written fill the melody from its start", () => {
  const tl = Timeline.build(ABC);
  assert.strictEqual(Align.autoAlign(tl, "Bambaşka bir", { early: true })[0], 0);
});

test("walking note by note: put, hold, skip", () => {
  const none = [null, null, null], count = 6;
  let at = { map: [0, 1, 2], melisma: none, g: 0, n: 1 };
  at = Placing.walk.put(at, at.g, at.n, count, oneZone);
  assert.deepStrictEqual([at.map, at.g, at.n], [[1, 2, 3], 1, 2]);
  at = Placing.walk.hold(at, at.g, at.n, count, oneZone);
  assert.deepStrictEqual([at.map, at.melisma, at.g, at.n], [[1, 3, 4], [1, null, null], 1, 3]);
  at = Placing.walk.skip(at, at.g, at.n, count, oneZone);
  assert.deepStrictEqual([at.map, at.melisma, at.n], [[1, 4, 5], [1, null, null], 4]);
  assert.strictEqual(Placing.walk.hold({ map: [0, 1, 2], melisma: none }, 0, 0, count, oneZone), null);
});

test("syllables typed in between find a note when only their neighbours move", () => {
  const out = Placing.settle({ map: [0, null, 1, 2], melisma: [null, null, null, null] }, 5);
  assert.deepStrictEqual(out.map, [0, 1, 2, 3]);
  assert.deepStrictEqual(Placing.settle({ map: [0, null, 1], melisma: [null, null, null] }, 2).map, [0, null, 1]);
});

test("the home screen app opens offline with every file the page loads", () => {
  const fs = require("fs"), path = require("path"), web = path.join(__dirname, "../web");
  const read = (name) => fs.readFileSync(path.join(web, name), "utf8");
  const shell = JSON.parse(read("sw.js").match(/const SHELL = (\[[^\]]*\])/)[1]);
  const loaded = [...read("index.html").matchAll(/<(?:script|link|img)[^>]*? (?:src|href)="([^":]+)"/g)].map((m) => `/${m[1]}`);
  assert.ok(loaded.includes("/recorder.js") && loaded.includes("/style.css"));
  assert.deepStrictEqual([...new Set(loaded)].filter((file) => !shell.includes(file)), []);
  const icons = JSON.parse(read("manifest.json")).icons.map((icon) => icon.src);
  for (const file of [...shell.slice(1), ...icons]) assert.ok(fs.existsSync(path.join(web, file)), file);
});

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log("ok  ", name); } catch (error) { failed++; console.log("FAIL", name, "\n   ", error.message); }
}
process.exit(failed ? 1 : 0);
