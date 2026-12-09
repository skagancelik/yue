"use strict";
// The voice model's notes (worker/voice_notes.py) as a score: on the beat grid of the SheetSage2
// transcription of the same recording when there is one (its tempo, meter, chords and Ins stay, the
// Vocal becomes the voice model's), else on a tempo fitted to the notes (Midi.toScore, the code the
// editor runs for MIDI files). Writes the ABC, prints a JSON report.
//     node voice-score.js <notes.json> <out.abc> [template.abc]
const fs = require("fs");
const path = require("path");

global.ScoreModel = require(path.join(__dirname, "..", "web", "score-model.js"));
const Midi = require(path.join(__dirname, "..", "web", "midi.js"));

const [notesFile, outFile, templateFile] = process.argv.slice(2);
const notes = JSON.parse(fs.readFileSync(notesFile, "utf8"));
const template = templateFile && fs.existsSync(templateFile) ? fs.readFileSync(templateFile, "utf8") : null;
let out;
try {
  out = Midi.toScore(notes, { template });
} catch (error) {
  if (!template) throw error;
  // A template that cannot be read (a broken bar) still leaves the notes: a fitted score of their own.
  out = Midi.toScore(notes, {});
  out.report.templateError = error.message;
}
fs.writeFileSync(outFile, out.abc);
process.stdout.write(JSON.stringify({ bpm: out.bpm, key: out.key, notes: out.notes, dropped: out.dropped, report: out.report }));
