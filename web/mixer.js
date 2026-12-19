// Mixer: plays a recording and its accompaniment parts (Eşlik) together, in time, from one play
// button, with a volume and a mute per track. The parts are made lined up with the recording (same
// start, same length), so every track starts at the same instant from the same offset.
// Web Audio: each track is decoded once, then played as an AudioBufferSourceNode through its own
// gain; a pause or a seek stops all sources and starts new ones from the new position.
const Mixer = (() => {
  const decoded = new Map();   // url -> Promise<AudioBuffer> (the presigned URL changes on reload)
  let current = null;          // the mixer that is playing; starting another stops it

  const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

  function decode(context, url) {
    if (!decoded.has(url)) {
      decoded.set(url, fetch(url).then((response) => {
        if (!response.ok) throw new Error(`Ses alınamadı (${response.status})`);
        return response.arrayBuffer();
      }).then((data) => context.decodeAudioData(data)).catch((error) => { decoded.delete(url); throw error; }));
    }
    return decoded.get(url);
  }

  // tracks: [{ name, url, file? (download name), volume? (0..1) }]. Returns the element.
  function create(tracks, { el, Icons, onError }) {
    const root = el("div", "mixer");
    const bar = el("div", "mixer-bar");
    const play = Icons.set(el("button", "btn primary small mixer-play"), "play", "Birlikte çal");
    play.type = "button";
    const seek = el("input", "mixer-seek");
    seek.type = "range";
    seek.min = 0;
    seek.step = 0.01;
    seek.value = 0;
    seek.disabled = true;
    const time = el("span", "muted small mixer-time", null, "0:00");
    bar.append(play, seek, time);
    root.append(bar);

    const state = { context: null, buffers: null, sources: [], startedAt: 0, offset: 0, playing: false, frame: 0 };
    const rows = tracks.map((track) => {
      const row = el("div", "mixer-track");
      const label = el("label", "check small");
      const on = el("input");
      on.type = "checkbox";
      on.checked = true;
      on.title = "Bu izi aç / kapat";
      label.append(on, ` ${track.name}`);
      const volume = el("input", "mixer-volume");
      volume.type = "range";
      volume.min = 0;
      volume.max = 1;
      volume.step = 0.01;
      volume.value = track.volume ?? 1;
      volume.title = "Ses düzeyi";
      row.append(label, volume);
      if (track.file) {
        const link = Icons.set(el("a", "btn ghost small"), "download", "WAV");
        link.href = track.url;
        link.download = track.file;
        row.append(link);
      } else row.append(el("span"));
      root.append(row);
      const t = { track, on, volume, gain: null };
      const apply = () => { if (t.gain) t.gain.gain.value = on.checked ? Number(volume.value) : 0; };
      on.onchange = apply;
      volume.oninput = apply;
      t.apply = apply;
      return t;
    });

    const length = () => Math.max(0, ...state.buffers.map((b) => b.duration));
    const position = () => (state.playing ? state.offset + state.context.currentTime - state.startedAt : state.offset);

    function tick() {
      if (!state.buffers) return;
      const at = Math.min(position(), length());
      seek.value = at;
      time.textContent = `${fmt(at)} / ${fmt(length())}`;
      if (state.playing && at >= length()) { stop(); state.offset = 0; seek.value = 0; return; }
      if (state.playing) state.frame = requestAnimationFrame(tick);
    }

    function stop() {
      if (state.playing) state.offset = position();
      for (const source of state.sources) { try { source.stop(); } catch (_) { /* already stopped */ } }
      state.sources = [];
      state.playing = false;
      cancelAnimationFrame(state.frame);
      Icons.set(play, "play", "Birlikte çal");
      if (current === api) current = null;
      tick();
    }

    function start() {
      if (current && current !== api) current.stop();
      current = api;
      const at = state.context.currentTime + 0.08;   // the same instant for every track
      state.sources = rows.map((t, k) => {
        const source = state.context.createBufferSource();
        source.buffer = state.buffers[k];
        t.gain = t.gain || state.context.createGain();
        t.apply();
        source.connect(t.gain).connect(state.context.destination);
        if (state.offset < source.buffer.duration) source.start(at, state.offset);
        return source;
      });
      state.startedAt = at;
      state.playing = true;
      Icons.set(play, "pause", "Duraklat");
      state.frame = requestAnimationFrame(tick);
    }

    play.onclick = async () => {
      if (state.playing) { stop(); return; }
      try {
        // Made inside the click so the browser lets it play.
        state.context = state.context || new (window.AudioContext || window.webkitAudioContext)();
        if (state.context.state === "suspended") await state.context.resume();
        if (!state.buffers) {
          play.disabled = true;
          Icons.set(play, "play", "Yükleniyor…");
          state.buffers = await Promise.all(tracks.map((t) => decode(state.context, t.url)));
          seek.max = length();
          seek.disabled = false;
          play.disabled = false;
        }
        start();
      } catch (error) {
        play.disabled = false;
        Icons.set(play, "play", "Birlikte çal");
        onError(error);
      }
    };
    seek.oninput = () => {
      const playing = state.playing;
      if (playing) stop();
      state.offset = Number(seek.value);
      tick();
      if (playing) start();
    };

    const api = { stop, root };
    // A redraw that drops this element must not leave it playing unseen.
    root.mixerStop = stop;
    return root;
  }

  return { create, stopAll: () => current && current.stop() };
})();

if (typeof module !== "undefined") module.exports = Mixer;
