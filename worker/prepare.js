"use strict";
// A cover made straight from the recording, in one step: the SheetSage2 score of the recording and
// the lyrics written with their tags become the request YuE2 gets (Arrange.fromRecording, the same
// code the studio runs in the browser), in the form the chosen model reads (Arrange.forModel).
// Prints JSON { abc, lyrics, style, cot, report }.
//     node prepare.js <score.abc> <request.json>    request: { lyrics, style, model? }
const fs = require("fs");
const path = require("path");

const web = path.join(__dirname, "..", "web");
for (const [name, file] of [["ScoreModel", "score-model"], ["LyricsLayout", "lyrics-layout"], ["Timeline", "timeline"], ["Align", "align"], ["Arrange", "arrange"]]) {
  global[name] = require(path.join(web, `${file}.js`));
}

const [abcFile, requestFile] = process.argv.slice(2);
const abc = fs.readFileSync(abcFile, "utf8");
const request = JSON.parse(fs.readFileSync(requestFile, "utf8"));
const out = Arrange.forModel(Arrange.fromRecording({ abc, lyrics: request.lyrics || "", style: request.style || "" }), request.model);
process.stdout.write(JSON.stringify({ abc: out.abc, lyrics: out.lyrics, style: out.style, cot: out.cot, report: out.report }));
