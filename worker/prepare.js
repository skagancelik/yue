"use strict";
// A cover made straight from the recording, in one step: the SheetSage2 score of the recording and
// the lyrics written with their tags become the request YuE2 gets (Arrange.fromRecording, the same
// code the studio runs in the browser), in the form the chosen model reads (Arrange.forModel).
// Prints JSON { abc, lyrics, style, cot, report }.
//     node prepare.js <score.abc> <request.json>    request: { lyrics, style, model?, audio?, rate? }
// audio: the recording as raw 32-bit float mono samples at `rate` (ffmpeg -f f32le), read by Voicing
// to tell where the singer hums (no words go there) from where words are sung.
const fs = require("fs");
const path = require("path");

const web = path.join(__dirname, "..", "web");
for (const [name, file] of [["ScoreModel", "score-model"], ["LyricsLayout", "lyrics-layout"], ["Timeline", "timeline"], ["Align", "align"], ["Voicing", "voicing"], ["Arrange", "arrange"]]) {
  global[name] = require(path.join(web, `${file}.js`));
}

const [abcFile, requestFile] = process.argv.slice(2);
const abc = fs.readFileSync(abcFile, "utf8");
const request = JSON.parse(fs.readFileSync(requestFile, "utf8"));
let frames = null;
if (request.audio && fs.existsSync(request.audio)) {
  const raw = fs.readFileSync(request.audio);
  const samples = new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4));
  frames = Voicing.frames(samples, Number(request.rate) || 16000);
}
const model = request.model === "ace" ? "ace" : "yue2";
const out = Arrange.forModel(Arrange.fromRecording({ abc, lyrics: request.lyrics || "", style: request.style || "", frames, model }), model);
process.stdout.write(JSON.stringify({ abc: out.abc, lyrics: out.lyrics, style: out.style, cot: out.cot, report: out.report }));
