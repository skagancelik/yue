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

  // A ZIP of the given files, stored (WAV and m4a do not compress), UTF-8 names.
  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function zip(files) {   // [{ name, bytes: Uint8Array }] -> Blob
    const parts = [], central = [];
    let offset = 0;
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    for (const file of files) {
      const name = new TextEncoder().encode(file.name);
      const crc = crc32(file.bytes), size = file.bytes.length;
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
      local.setUint16(10, dosTime, true); local.setUint16(12, dosDate, true);
      local.setUint32(14, crc, true); local.setUint32(18, size, true); local.setUint32(22, size, true);
      local.setUint16(26, name.length, true);
      const entry = new DataView(new ArrayBuffer(46));
      entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); entry.setUint16(6, 20, true);
      entry.setUint16(8, 0x0800, true); entry.setUint16(12, dosTime, true); entry.setUint16(14, dosDate, true);
      entry.setUint32(16, crc, true); entry.setUint32(20, size, true);
      entry.setUint32(24, size, true); entry.setUint16(28, name.length, true); entry.setUint32(42, offset, true);
      parts.push(local, name, file.bytes);
      central.push(entry, name);
      offset += 30 + name.length + size;
    }
    const centralSize = central.reduce((n, part) => n + part.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end], { type: "application/zip" });
  }

  // tracks: [{ name, url, file? (name in downloads and the ZIP), download? (a URL that saves as
  // that name), volume? (0..1) }]; zipName: the "Tümünü indir" file. Returns the element.
  function create(tracks, { el, Icons, onError, zipName = "eslik.zip" }) {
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
    const all = Icons.set(el("button", "btn ghost small"), "download", "Tümünü indir");
    all.type = "button";
    all.title = "Kaydın ve bütün parçaların tek ZIP'te (kayıt olduğu gibi, parçalar WAV)";
    all.onclick = async () => {
      all.disabled = true;
      Icons.set(all, "download", "Hazırlanıyor…");
      try {
        const files = await Promise.all(tracks.map(async (track) => {
          const response = await fetch(track.url);
          if (!response.ok) throw new Error(`${track.name} alınamadı (${response.status})`);
          return { name: track.file, bytes: new Uint8Array(await response.arrayBuffer()) };
        }));
        const url = URL.createObjectURL(zip(files));
        const save = document.createElement("a");
        save.href = url;
        save.download = zipName;
        document.body.append(save);
        save.click();
        save.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } catch (error) { onError(error); }
      all.disabled = false;
      Icons.set(all, "download", "Tümünü indir");
    };
    bar.append(play, seek, time, all);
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
      if (track.download) {
        const link = Icons.set(el("a", "btn ghost small"), "download", "WAV");
        link.href = track.download || track.url;   // download: a link that saves under the file's name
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

  return { create, zip, crc32, stopAll: () => current && current.stop() };
})();

if (typeof module !== "undefined") module.exports = Mixer;
