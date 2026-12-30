"use strict";
// Correcting which syllable sits on which note, one small step at a time (the editor's key pad).
// A layout is { map, melisma }: the vocal note of every syllable (null = on no note) and how many
// more notes it is held over where that was set by hand (null = automatic). Nothing here changes
// the words: a note that goes away leaves its syllables to the notes around it.

const Placing = (() => {
  // Notes first+1 … first+gone went into note `first` (joined), or with own = false the notes
  // first … first+gone-1 were deleted. The syllables that sat on them go on the notes after, pushing
  // the next ones on, when the phrase still has a note with no syllable to take them (an extra note
  // was what kept them apart); otherwise they share the nearest note left in it. `zone`: the first and
  // last note of the phrase, `count`: how many notes there are, both on the new score (zone null = the
  // whole phrase went: its syllables are on no note then).
  function dropNotes({ map, melisma }, first, gone, count, zone, own = true) {
    const from = own ? first + 1 : first, to = from + gone;   // the numbers that went
    const homeless = [];
    let next = map.map((n, g) => {
      if (n == null || n < from) return n;
      if (n >= to) return n - gone;
      homeless.push(g);
      return null;
    });
    const held = melisma.map((k, g) => {
      if (k == null || map[g] == null) return k;
      const a = map[g] + 1, z = map[g] + k;   // the notes it is held over
      return Math.max(0, k - Math.max(0, Math.min(z, to - 1) - Math.max(a, from) + 1));
    });
    let shared = 0, pushed = 0, loose = 0;
    const inside = (n) => zone && n != null && n >= zone[0] && n <= zone[1];
    for (const g of homeless) {
      if (!zone) { loose++; continue; }
      let prev = null;
      for (let i = g - 1; i >= 0 && prev == null; i--) prev = next[i];
      const start = Math.max(from, (prev ?? -1) + 1);
      const out = inside(start) ? Align.flow(next, [g], start, count) : null;
      if (out && typeof out !== "string" && !out.lost && out.map.every((n, i) => n === next[i] || inside(n))) {
        next = out.map;
        pushed += out.pushed;
        continue;
      }
      // No room: together with the syllable before it.
      next[g] = own ? Math.max(first, prev ?? 0) : inside(prev) ? prev : zone[0];
      shared++;
    }
    return { map: next, melisma: held, moved: homeless.length - shared - loose, shared, pushed, loose };
  }

  // A note was put in after note n (a split, or a new one): the numbers after it go up. A split note
  // with two syllables on it gives the second half of them the new note.
  function addNote({ map, melisma }, n, split = false) {
    const on = map.map((m, g) => (m === n ? g : -1)).filter((g) => g >= 0);
    const over = split && on.length > 1 ? new Set(on.slice(Math.ceil(on.length / 2))) : new Set();
    return {
      map: map.map((m, g) => (over.has(g) || (m != null && m > n) ? m + 1 : m)),
      melisma: melisma.map((k, g) => (k != null && map[g] != null && map[g] <= n && (split ? n <= map[g] + k : n < map[g] + k) ? k + 1 : k)),
    };
  }

  // Syllables gs put on the notes from `start` (their spacing kept with keepShape), the ones in the way
  // pushed along like Align.flow does, but only to the end of their own phrase, where they share the
  // last note: a word moved in one line leaves the other lines where they are. `zoneOf(n)`: the first
  // and last note of the phrase note n is in. Returns { map, pushed, shared } or an error text.
  function move(map, gs, start, count, zoneOf, keepShape = false) {
    const first = Math.min(...gs), end = Math.max(...gs);
    const alone = Align.flow(map.map((n, g) => (g >= first && g <= end ? n : null)), gs, start, count, keepShape);
    if (typeof alone === "string") return alone;
    const out = map.map((n, g) => (g >= first && g <= end ? alone.map[g] : n));
    let pushed = 0, shared = 0;
    for (let g = end + 1, last = out[end]; g < out.length; g++) {
      if (map[g] == null) continue;
      if (map[g] > last) break;
      const to = Math.min(last + 1, Math.max(last, zoneOf(map[g])[1]));
      if (to !== map[g]) pushed++;
      if (to === last) shared++;
      out[g] = last = to;
    }
    for (let g = first - 1, next = out[first]; g >= 0; g--) {
      if (map[g] == null) continue;
      if (map[g] < next) break;
      const to = Math.max(next - 1, Math.min(next, zoneOf(map[g])[0]));
      if (to !== map[g]) pushed++;
      if (to === next) shared++;
      out[g] = next = to;
    }
    return { map: out, pushed, shared };
  }

  // Syllable g sung over `by` more notes (or fewer); the ones after it in the phrase move on when they
  // are in the way, and come back when it lets go of a note. `now`: how many extra notes it is sung over
  // at the moment. Returns the layout or an error text.
  function hold({ map, melisma }, g, by, now, count, zoneOf) {
    const n = map[g];
    if (n == null) return "Bu hece bir notada değil; önce bir notaya koy.";
    const want = now + by;
    if (want < 0) return "Hece zaten tek notada.";
    if (n + want >= count) return "Sonrasında nota kalmadı.";
    let next = map, pushed = 0;
    const g2 = map.findIndex((m, i) => i > g && m != null), hi = zoneOf(n)[1];
    if (g2 >= 0 && by < 0 && map[g2] === n + now + 1 && map[g2] <= hi) {
      next = [...map];
      for (let i = g2, last = map[g2]; i < map.length && map[i] != null && map[i] <= hi && map[i] <= last + 1; i++) {
        last = map[i];
        next[i] = map[i] + by;
        pushed++;
      }
    } else if (g2 >= 0 && map[g2] <= n + want) {
      if (map[g2] === n) return "Bu nota iki hece taşıyor; önce notayı böl ya da heceyi kaydır.";
      if (n + want >= hi && map[g2] <= hi) return "Bu cümlede uzatacak nota kalmadı.";
      const out = move(map, [g2], n + want + 1, count, zoneOf);
      if (typeof out === "string") return out;
      next = out.map;
      pushed = out.pushed + 1;
    }
    return { map: next, melisma: melisma.map((k, i) => (i === g ? want : k)), pushed };
  }

  // Syllable g put on note n and everything after it laid out again from there: the rest of its line on
  // the phrases from n, the lines after that along the melody. Hand-set holds from g on go.
  function layFrom(tl, lyrics, { map, melisma }, g, n) {
    const { lines, sylls } = Align.lyricLines(lyrics);
    const tail = (from) => {   // the timeline from note `from` on, its notes numbered from 0
      const vocal = tl.vocal.slice(from).map((v, i) => ({ ...v, number: i }));
      return { ...tl, vocal };
    };
    // Syllables before it that sat on n or later are pushed back.
    const base = Align.flow(map, [g], n, tl.vocal.length);
    const out = (typeof base === "string" ? map : base.map).map((m, i) => (i < g && (m == null || m < n) ? m : null));
    const rest = lines.find((l) => l.gs.includes(g)).gs.filter((x) => x >= g);
    const here = tail(n), ps = Align.phrases(here);
    let best = null;
    for (let k = 1; k <= Math.min(4, ps.length); k++) {
      const fit = Align.fitLine(here, sylls, rest, ps.slice(0, k).map((p) => p.notes));
      const cost = fit && fit.cost + 0.7 * (k - 1);
      if (fit && (!best || cost < best.cost)) best = { cost, notes: fit.notes, end: n + ps.slice(0, k).reduce((sum, p) => sum + p.notes.length, 0) };
    }
    if (!best) {   // more syllables than notes: one per note as far as they go
      best = { notes: rest.map((_, i) => (i < here.vocal.length ? i : null)), end: n + rest.length };
    }
    rest.forEach((x, i) => { out[x] = best.notes[i] == null ? null : n + best.notes[i]; });
    const g2 = rest[rest.length - 1] + 1;
    if (g2 < sylls.length && best.end < tl.vocal.length) {
      // The tag before the next line goes along, so the sections still find their own.
      const lineStart = lyrics.lastIndexOf("\n", sylls[g2].from - 1) + 1;
      const before = lyrics.slice(sylls[g2 - 1].to, lineStart);
      const text = before.slice(before.indexOf("\n") + 1) + lyrics.slice(lineStart);
      const laid = Align.autoAlign(tail(best.end), text);
      if (laid.length === sylls.length - g2) laid.forEach((m, i) => { out[g2 + i] = m == null ? null : m + best.end; });
    }
    return { map: out, melisma: melisma.map((k, i) => (i < g ? k : null)) };
  }

  // Syllables on no note put on one when that only pushes syllables near them: right after the
  // syllable before them. Used while the lyrics are typed.
  function settle({ map, melisma }, count, reach = 12) {
    let next = map;
    for (let g = 0; g < next.length; g++) {
      if (next[g] != null) continue;
      let prev = null;
      for (let i = g - 1; i >= 0 && prev == null; i--) prev = next[i];
      if (prev == null || prev + 1 >= count) continue;
      const out = Align.flow(next, [g], prev + 1, count);
      if (typeof out !== "string" && !out.lost && out.pushed <= reach) next = out.map;
    }
    return { map: next, melisma };
  }

  // ---- laying the words note by note: at note n, syllable g is the next one to sing
  const push = (map, g, n, count, zoneOf) => {   // syllable g and the ones after it start after note n - 1
    if (g >= map.length || map[g] == null || map[g] >= n) return map;
    const out = move(map, [g], n, count, zoneOf);
    return typeof out === "string" ? map.map((m, i) => (i >= g && m != null && m < n ? null : m)) : out.map;
  };
  const walk = {
    // Syllable g on note n, sung only there until told otherwise.
    put({ map, melisma }, g, n, count, zoneOf) {
      const out = move(map, [g], n, count, zoneOf);
      if (typeof out === "string") return null;
      return { map: out.map, melisma: melisma.map((k, i) => (i === g ? 0 : k)), g: g + 1, n: n + 1 };
    },
    // Note n carries on the syllable before.
    hold({ map, melisma }, g, n, count, zoneOf) {
      if (!g || map[g - 1] == null || map[g - 1] >= n) return null;
      return { map: push(map, g, n + 1, count, zoneOf), melisma: melisma.map((k, i) => (i === g - 1 ? n - map[g - 1] : k)), g, n: n + 1 };
    },
    // Nothing is sung on note n.
    skip({ map, melisma }, g, n, count, zoneOf) {
      const cut = melisma.map((k, i) => (i === g - 1 && map[i] != null && map[i] < n && (k == null || map[i] + k >= n) ? n - 1 - map[i] : k));
      return { map: push(map, g, n + 1, count, zoneOf), melisma: cut, g, n: n + 1 };
    },
  };

  return { dropNotes, addNote, move, hold, layFrom, settle, walk };
})();

if (typeof module !== "undefined") module.exports = Placing;
