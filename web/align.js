"use strict";
// Putting the lyrics on the vocal notes, for the timeline editor.
//
// autoAlign: a first layout that follows the melody's phrases. The vocal notes are cut into phrases
// where the singer breathes (a rest of an eighth or more) and where a score section starts; the
// lyric lines are then matched to the phrases in order (dynamic programming), a line taking one to
// four phrases or two short lines sharing one, a phrase left out when no line fits it (a hummed or
// played part). A lyric section that starts where the score has a section of the same name is
// preferred. Inside a line fitLine decides which notes start a syllable, which carry the one
// before (melisma) and which take two.
//
// flow: what a drag does. The moved syllables are laid on the notes from the drop point one per
// note (or keep their spacing); syllables they run into are pushed along instead of blocking the
// move, and pushed past the last note they go on no note.

const Align = (() => {
  const sectionName = (text) => LyricsLayout.sectionName(text);

  // [{ gs: [syllable indices], section, first }]: the lyric lines that have syllables.
  function lyricLines(lyrics) {
    const sylls = LyricsLayout.allSyllables(lyrics);
    const starts = [0];
    for (let i = 0; i < lyrics.length; i++) if (lyrics[i] === "\n") starts.push(i + 1);
    const lineAt = (offset) => {
      let lo = 0, hi = starts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
      return lo;
    };
    const lines = [];
    let last = null;
    sylls.forEach((syl, g) => {
      const line = lineAt(syl.from);
      if (!last || last.line !== line) {
        last = { line, gs: [], section: syl.section, first: !lines.length || lines[lines.length - 1].section !== syl.section };
        lines.push(last);
      }
      last.gs.push(g);
    });
    return { lines, sylls };
  }

  // [{ notes: [vocal note numbers], name }]: name = the score section the phrase starts, when it is
  // the first sung phrase of that section.
  function phrases(tl) {
    const minGap = Math.max(1, tl.unit / 8);
    const cuts = tl.sections.map((s) => ({ u: tl.bars[s.from].u0, name: sectionName(s.label || "") }));
    const sectionAt = (u) => { let k = 0; cuts.forEach((c, i) => { if (c.u <= u) k = i; }); return k; };
    const out = [];
    let current = null;
    tl.vocal.forEach((note, i) => {
      const prev = tl.vocal[i - 1];
      const k = sectionAt(note.u0);
      const newSection = !prev || sectionAt(prev.u0) !== k;
      if (!prev || newSection || note.u0 - prev.u1 >= minGap) {
        current = { notes: [], name: newSection && cuts.length ? cuts[k].name || null : null };
        out.push(current);
      }
      current.notes.push(note.number);
    });
    return out;
  }

  // ---- syllables on the notes of a line
  // Inside a line YuE2 has to guess which notes start a syllable; it guesses best when the score
  // says it plainly: one syllable on one note. Where a line has more notes than syllables, some
  // notes carry on the syllable before (a melisma), where it has fewer, some notes take two. Which
  // ones is chosen by what singers do: a repeated pitch, a note on the beat and a long note start a
  // syllable; short passing notes and a phrase's last note carry the one before; two syllables share
  // a long note rather than a short one; a breath (a new phrase) falls between words, not inside one.
  // fitLine returns { cost, notes: [note number per syllable] } or null when it cannot fit at all.
  function fitLine(tl, sylls, gs, groups) {
    const all = [], starts = new Set();
    groups.forEach((p) => { starts.add(all.length); all.push(...p); });
    const s = gs.length, n = all.length;
    if (!s || !n || s > 2 * n) return null;
    const sixteenth = Math.max(1, tl.unit / 16), eighth = Math.max(1, tl.unit / 8), quarter = Math.max(1, tl.unit / 4);
    const note = (j) => tl.vocal[all[j]];
    const barStart = (v) => (tl.bars[v.bar] ? tl.bars[v.bar].u0 : 0);
    const onBeat = (v) => (v.u0 - barStart(v)) % quarter === 0;
    const len = (v) => v.u1 - v.u0;
    const lastOfPhrase = (j) => j === n - 1 || starts.has(j + 1);
    // A syllable that begins a phrase but not its word: the breath would cut the word.
    const midWord = (i) => i > 0 && sylls[gs[i - 1]] && sylls[gs[i - 1]].joined;
    const on = (i, j) => {
      let c = len(note(j)) < sixteenth ? 0.3 : 0;
      if (starts.has(j) && j > 0 && midWord(i)) c += 2;
      return c;
    };
    // After the line's last syllable (i === s) the notes are its held end, cheaper than a melisma
    // inside the line; a repeated pitch still wants a syllable of its own.
    const cont = (i, j) => {
      const v = note(j), prev = note(j - 1);
      let c = i === s ? 0.15 : 0.3;
      // A repeated pitch after a short note is a new syllable; after a long one it is often the
      // same sound cut in two by the transcription.
      if (v.midi === prev.midi) c += len(prev) < quarter ? 1.2 : 0.3;
      if (i < s && onBeat(v)) c += 0.3;
      if (i < s && len(v) >= quarter) c += 0.3;
      if (i < s && lastOfPhrase(j)) c -= 0.2;
      return c;
    };
    const dbl = (i, j) => 1.6 + (len(note(j)) < eighth ? 1 : 0) + (sylls[gs[i]] && !sylls[gs[i]].joined ? 0.3 : 0) + (starts.has(j) && j > 0 && midWord(i) ? 2 : 0);
    const INF = Infinity;
    const dp = Array.from({ length: s + 1 }, () => new Array(n + 1).fill(INF));
    const back = Array.from({ length: s + 1 }, () => new Array(n + 1).fill(null));
    dp[0][0] = 0;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i <= s; i++) {
        const here = dp[i][j];
        if (here === INF) continue;
        const go = (i2, cost, kind) => { if (here + cost < dp[i2][j + 1]) { dp[i2][j + 1] = here + cost; back[i2][j + 1] = kind; } };
        if (i < s) go(i + 1, on(i, j), 1);
        if (i + 1 < s) go(i + 2, dbl(i, j), 2);
        if (i > 0 && !starts.has(j)) go(i, cont(i, j), 0);
      }
    }
    if (dp[s][n] === INF) return null;
    const out = new Array(s);
    for (let i = s, j = n; j > 0; j--) {
      const kind = back[i][j];
      for (let k = 0; k < kind; k++) out[--i] = all[j - 1];
    }
    return { cost: dp[s][n], notes: out };
  }

  // How badly a line fits some phrases, when nothing fits: as many notes as syllables is the goal.
  const misfit = (s, n) => (s > n ? (s - n) * 1.6 : (n - s) * 0.5) + 4;

  function autoAlign(tl, lyrics) {
    const { lines, sylls } = lyricLines(lyrics || "");
    const map = new Array(sylls.length).fill(null);
    const ps = phrases(tl);
    if (!lines.length || !ps.length) return map;
    const names = LyricsLayout.lyricSections(lyrics).map((s) => s.name);
    const L = lines.length, P = ps.length;
    const cache = new Map();
    // The fit of syllables gs (lines i.. as key) on phrases j..j+k-1.
    const fitOf = (key, gs, j, k) => {
      const id = `${key}:${j}:${k}`;
      if (!cache.has(id)) {
        const groups = ps.slice(j, j + k).map((p) => p.notes);
        const found = fitLine(tl, sylls, gs, groups);
        const n = groups.reduce((sum, p) => sum + p.length, 0);
        cache.set(id, found ? { cost: found.cost, notes: found.notes, groups } : { cost: misfit(gs.length, n), notes: null, groups });
      }
      return cache.get(id);
    };
    const bonus = (i, j) => {
      if (!lines[i].first) return 0;
      const name = names[lines[i].section];
      if (ps[j].name && name && ps[j].name === name) return -2.5;
      return ps[j].name ? -0.5 : 0.3;
    };
    const skip = (i, j) => (i === 0 || i === L ? 0.3 : 1) * ps[j].notes.length + (i === 0 || i === L ? 0 : 1);
    const INF = Infinity;
    const dp = Array.from({ length: L + 1 }, () => new Array(P + 1).fill(INF));
    const back = Array.from({ length: L + 1 }, () => new Array(P + 1).fill(null));
    dp[0][0] = 0;
    const relax = (i, j, cost, step) => { if (cost < dp[i][j]) { dp[i][j] = cost; back[i][j] = step; } };
    for (let i = 0; i <= L; i++) {
      for (let j = 0; j <= P; j++) {
        const here = dp[i][j];
        if (here === INF) continue;
        if (j < P) relax(i, j + 1, here + skip(i, j), { type: "skip", i, j });
        if (i < L) {
          for (let k = 1; k <= 4 && j + k <= P; k++) {
            const f = fitOf(`${i}`, lines[i].gs, j, k);
            relax(i + 1, j + k, here + f.cost + 0.7 * (k - 1) + bonus(i, j), { type: "line", i, j, k, f });
          }
        }
        if (i + 1 < L && j < P && lines[i].section === lines[i + 1].section) {
          const f = fitOf(`${i}+`, [...lines[i].gs, ...lines[i + 1].gs], j, 1);
          relax(i + 2, j + 1, here + f.cost + 1.2 + bonus(i, j), { type: "pair", i, j, f });
        }
      }
    }
    const steps = [];
    for (let i = L, j = P; i || j;) {
      const step = back[i][j];
      if (!step) break;
      steps.push(step);
      i = step.i;
      j = step.j;
    }
    for (const step of steps.reverse()) {
      if (step.type === "skip") continue;
      const gs = step.type === "pair" ? [...lines[step.i].gs, ...lines[step.i + 1].gs] : lines[step.i].gs;
      if (step.f.notes) gs.forEach((g, x) => { map[g] = step.f.notes[x]; });
      else place(map, gs, step.f.groups);
    }
    return map;
  }

  // Syllables gs on the phrases' notes when fitLine finds no way (far more syllables than notes):
  // spread evenly, several on a note.
  function place(map, gs, groups) {
    const all = groups.flat();
    const s = gs.length, n = all.length;
    gs.forEach((g, i) => { map[g] = all[n === 1 || s === 1 ? 0 : Math.round((i * (n - 1)) / (s - 1))]; });
  }

  // The syllables of the word syllable g is in.
  function wordOf(sylls, g) {
    let a = g, b = g;
    while (a > 0 && sylls[a - 1].joined) a--;
    while (b < sylls.length - 1 && sylls[b].joined) b++;
    return range(a, b);
  }

  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, k) => a + k);

  // Lays syllables gs (in order; the span between the first and the last moves as one) on the
  // notes from note start: one per note, or with keepShape their old distances (two on one note stay
  // together). Others that are in the way are pushed along. Returns { map, pushed, lost } or an
  // error text.
  function flow(map, gs, start, count, keepShape = false) {
    if (!gs.length) return "Önce hece seç.";
    const span = range(Math.min(...gs), Math.max(...gs));
    const out = [...map];
    const base = span.map((g) => map[g]).find((n) => n != null);
    let prev = null;
    span.forEach((g, i) => {
      let n;
      if (!keepShape || base == null) n = start + i;
      else if (map[g] == null) n = prev == null ? start : prev + 1;
      else {
        n = start + map[g] - base;
        const shared = i > 0 && map[g - 1] != null && map[g - 1] === map[g];
        if (prev != null) n = shared ? Math.max(n, prev) : Math.max(n, prev + 1);
      }
      out[g] = n;
      prev = n;
    });
    if (out[span[0]] < 0) return "Bu kadar sola sığmıyor.";
    if (out[span[span.length - 1]] >= count) return "Seçili heceler buradan sonra notalara sığmıyor; daha sola bırak.";
    let pushed = 0, lost = 0;
    // To the right: each later syllable must come after the one before it.
    let last = out[span[span.length - 1]];
    for (let g = span[span.length - 1] + 1; g < out.length; g++) {
      if (out[g] == null) continue;
      if (out[g] > last) break;
      pushed++;
      if (last + 1 >= count) { out[g] = null; lost++; continue; }
      out[g] = last = last + 1;
    }
    // To the left: each earlier syllable must come before the one after it.
    let next = out[span[0]];
    for (let g = span[0] - 1; g >= 0; g--) {
      if (out[g] == null) continue;
      if (out[g] < next) break;
      pushed++;
      if (next - 1 < 0) { out[g] = null; lost++; continue; }
      out[g] = next = next - 1;
    }
    return { map: out, pushed, lost };
  }

  return { autoAlign, fitLine, phrases, lyricLines, flow, wordOf, range };
})();

if (typeof module !== "undefined") module.exports = Align;
