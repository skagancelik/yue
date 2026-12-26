"use strict";
// Ses kaydet: a song idea recorded in the studio, on a phone first of all. One tap starts recording;
// the name, the song it belongs to and the YouTube upload are asked afterwards. Every second of the
// take is written to IndexedDB as it comes, so a closed tab, a phone call or a failed upload never
// loses it: an unsaved take is offered again the next time the studio opens.

const Recorder = (() => {
  // ---- pure parts (tests/web.test.js)
  const FORMATS = ["audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
  const MAX_BYTES = 39 * 1024 * 1024;   // the studio takes 40 MB
  const BITRATE = 160000;
  const SILENT_START = 6;               // seconds without a first chunk (one comes every second)

  const pickFormat = (supported) => FORMATS.find(supported) || "";
  const baseType = (mime) => (mime || "audio/webm").split(";")[0].trim().toLowerCase();
  const extension = (mime) => ({ "audio/mp4": "m4a", "audio/ogg": "ogg" }[baseType(mime)] || "webm");
  const clock = (seconds) => {
    const s = Math.max(0, Math.floor(seconds)), h = Math.floor(s / 3600), pad = (n) => String(n).padStart(2, "0");
    return h ? `${h}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
  };
  // What a take is called until it is given a name: the song's name when it has one, and the moment.
  const defaultName = (date, song) => {
    const when = `${date.toLocaleDateString("tr-TR", { day: "numeric", month: "long" })} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    return song ? `${song.slice(0, 150)} · ${when}` : `Beste ${when}`;
  };
  const pure = { FORMATS, pickFormat, baseType, extension, clock, defaultName };
  if (typeof document === "undefined") return pure;

  // ---- takes kept on the device
  const store = {
    db: null,
    open() {
      return this.db || (this.db = new Promise((resolve, reject) => {
        const request = indexedDB.open("yue-recorder", 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("takes", { keyPath: "id" });
          request.result.createObjectStore("chunks", { keyPath: ["take", "n"] });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }));
    },
    async run(mode, work) {
      const tx = (await this.open()).transaction(["takes", "chunks"], mode);
      const result = work(tx.objectStore("takes"), tx.objectStore("chunks"));
      return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve(result && result.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    },
    range: (id) => IDBKeyRange.bound([id, 0], [id, Infinity]),
    add(take, n, data) {
      return this.run("readwrite", (takes, chunks) => { takes.put(take); if (data) chunks.put({ take: take.id, n, data }); });
    },
    takes() { return this.run("readonly", (takes) => takes.getAll()); },
    chunks(id) { return this.run("readonly", (_, chunks) => chunks.getAll(this.range(id))); },
    remove(id) { return this.run("readwrite", (takes, chunks) => { takes.delete(id); chunks.delete(this.range(id)); }); },
  };

  // ---- the recording
  let take = null;       // { id, started, mime, seconds, touched, folder } + parts (not stored)
  let parts = [];
  let live = null;       // { recorder, stream, context, analyser, timer, frame, since, wake }
  let folderHint = null; // the song the recorder was opened from
  let saving = false;
  let nameTouched = false;
  let uploaded = null;   // what is already on the server of the take being saved: { key, folder }
  let closed = null;     // the take this tab last closed unsaved (offered at once)
  const dialog = $("rec");
  const show = (state) => { dialog.dataset.state = state; };
  const seconds = () => take.seconds + (live && live.since ? (performance.now() - live.since) / 1000 : 0);
  const record = () => ({ id: take.id, started: take.started, mime: take.mime, seconds: seconds(), touched: Date.now(), folder: take.folder });

  // From the home screen there are no site settings: iOS asks again when the app is opened anew.
  const installed = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
  const RESTART = "uygulamayı uygulama değiştiriciden yukarı kaydırıp kapat, yeniden aç";
  const MIC_ERRORS = {
    NotAllowedError: installed ? `Mikrofon açılamadı. Bir kez ${RESTART} ve sorulduğunda mikrofona izin ver.`
      : "Mikrofon izni verilmedi. Tarayıcının site ayarlarından studio.serkanify.com için mikrofona izin ver, sonra tekrar dene.",
    NotFoundError: "Mikrofon bulunamadı.",
    NotReadableError: "Mikrofonu başka bir uygulama kullanıyor. Onu kapatıp tekrar dene.",
  };

  async function start(folderId) {
    if (live || saving) return;
    folderHint = folderId || null;
    for (const audio of document.querySelectorAll("audio")) audio.pause();
    if (typeof pb !== "undefined") { pb.main.pause(); pb.vocals.pause(); }
    $("rec-error").textContent = "";
    $("rec-warn").textContent = "";
    $("rec-time").textContent = "0:00";
    levels = [];
    drawLevels();
    show("starting");
    if (!dialog.open) dialog.showModal();
    const attempt = live = { opening: true };
    let stream;
    try {
      if (!navigator.mediaDevices || !window.MediaRecorder) throw new Error("Bu tarayıcı ses kaydedemiyor. Telefonda güncel Safari ya da Chrome kullan.");
      // The voice as it is: the call-quality filters eat sung notes and an instrument behind them.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 1 } } });
      if (live !== attempt) { stream.getTracks().forEach((t) => t.stop()); return; }
      const mime = pickFormat((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: BITRATE });
      take = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, started: Date.now(), mime: recorder.mimeType || mime, seconds: 0, folder: folderHint };
      parts = [];
      uploaded = null;
      const own = take;
      let bytes = 0, n = 0;
      recorder.ondataavailable = async (event) => {
        if (!event.data.size) return;
        parts.push(event.data);
        bytes += event.data.size;
        const at = n++;
        if (!at && live) $("rec-warn").textContent = "";
        if (bytes > MAX_BYTES && recorder.state !== "inactive") {
          $("rec-review-note").textContent = "Kayıt 40 MB sınırına ulaştığı için durduruldu.";
          stop();
        }
        const info = record();
        try {
          const data = await event.data.arrayBuffer();
          if (take === own) await store.add(info, at, data);
        } catch (error) {
          console.warn(error);
          if (live) $("rec-warn").textContent = "Kayıt bu cihazda yedeklenemiyor; bitince hemen kaydet.";
        }
      };
      recorder.onstop = () => { if (take === own) review(); };
      recorder.onerror = () => stop();
      // A phone call or another app can take the microphone away.
      const track = stream.getAudioTracks()[0];
      track.onended = () => stop();
      track.onmute = () => { if (live && !live.opening) $("rec-warn").textContent = "Mikrofon şu an ses almıyor (arama ya da başka bir uygulama olabilir)."; };
      track.onunmute = () => { $("rec-warn").textContent = ""; };
      recorder.start(1000);
      live = { recorder, stream, since: performance.now() };
      $("rec-review-note").textContent = "";
      show("recording");
      live.timer = setInterval(() => {
        $("rec-time").textContent = clock(seconds());
        // iOS home screen apps sometimes start a recorder that never delivers anything.
        if (!n && seconds() > SILENT_START) $("rec-warn").textContent = installed ? `Ses gelmiyor, bu kayıt boş kalabilir. Kaydı bitir, ${RESTART}.` : "Ses gelmiyor, bu kayıt boş kalabilir. Kaydı bitirip sayfayı yenile.";
      }, 200);
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      watchLevel(stream);
      keepAwake();
    } catch (error) {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      if (live === attempt) live = null;
      $("rec-error").textContent = MIC_ERRORS[error.name] || error.message || "Kayıt başlatılamadı";
      show("failed");
    }
  }

  // The screen going dark stops a recording on phones.
  async function keepAwake() {
    try { if (live && navigator.wakeLock && !document.hidden) live.wake = await navigator.wakeLock.request("screen"); } catch (_) { /* battery saver */ }
  }
  document.addEventListener("visibilitychange", () => { if (live && !live.opening && !document.hidden) keepAwake(); });
  window.addEventListener("beforeunload", (event) => { if ((live && live.recorder) || saving) event.preventDefault(); });

  function pause() {
    if (!live || !live.recorder) return;
    if (live.recorder.state === "recording") {
      live.recorder.pause();
      take.seconds = seconds();
      live.since = null;
      show("paused");
    } else if (live.recorder.state === "paused") {
      live.recorder.resume();
      live.since = performance.now();
      show("recording");
    }
  }

  function stop() {
    if (!live) return;
    const ended = live;
    if (!ended.recorder) { live = null; if (dialog.open) dialog.close(); return; }
    take.seconds = seconds();
    live = null;
    clearInterval(ended.timer);
    cancelAnimationFrame(ended.frame);
    if (ended.context) ended.context.close().catch(() => {});
    if (ended.wake) ended.wake.release().catch(() => {});
    if (ended.recorder.state !== "inactive") ended.recorder.stop();   // → the last chunk, then onstop → review
    ended.stream.getTracks().forEach((t) => { t.onended = t.onmute = null; t.stop(); });
  }

  // ---- the level, drawn as bars that move left: proof that the microphone hears
  let levels = [];
  function watchLevel(stream) {
    const own = live;
    try {
      own.context = new (window.AudioContext || window.webkitAudioContext)();
      own.context.resume().catch(() => {});
      const analyser = own.context.createAnalyser();
      analyser.fftSize = 2048;
      own.context.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      let last = 0;
      const tick = (at) => {
        if (live !== own) return;
        own.frame = requestAnimationFrame(tick);
        if (at - last < 60 || own.recorder.state !== "recording") return;
        last = at;
        analyser.getByteTimeDomainData(data);
        let peak = 0;
        for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
        levels.push(peak);
        drawLevels();
      };
      own.frame = requestAnimationFrame(tick);
    } catch (error) { console.warn(error); }
  }

  function drawLevels() {
    const canvas = $("rec-wave"), scale = window.devicePixelRatio || 1;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width) return;
    if (canvas.width !== Math.round(width * scale)) { canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale); }
    const draw = canvas.getContext("2d");
    draw.setTransform(scale, 0, 0, scale, 0, 0);
    draw.clearRect(0, 0, width, height);
    draw.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--accent-2");
    const step = 6, count = Math.floor(width / step);
    levels = levels.slice(-count);
    levels.forEach((level, i) => {
      const h = Math.max(3, Math.min(1, Math.sqrt(level) * 1.1) * height);
      draw.fillRect(width - (levels.length - i) * step, (height - h) / 2, 3, h);
    });
  }

  // ---- after the recording: listen, name it, pick its song, save
  function review() {
    if (!parts.length) {
      store.remove(take.id).catch(() => {});
      take = null;
      $("rec-error").textContent = "Kayıt boş kaldı, tekrar dene.";
      show("failed");
      return;
    }
    const blob = new Blob(parts, { type: baseType(take.mime) });
    const audio = $("rec-play");
    if (audio.src) URL.revokeObjectURL(audio.src);
    audio.src = URL.createObjectURL(blob);
    $("rec-length").textContent = clock(take.seconds);
    const options = [new Option("＋ Yeni şarkı", ""), ...folders.map((f) => new Option(f.name, f.id))];
    $("rec-song").replaceChildren(...options);
    $("rec-song").value = folders.some((f) => f.id === take.folder) ? take.folder : "";
    nameTouched = false;
    suggestName();
    $("rec-save-error").textContent = "";
    $("rec-bar").style.width = "0";
    renderYoutube();
    show("review");
    if (!dialog.open) dialog.showModal();
  }

  function suggestName() {
    const folder = folders.find((f) => f.id === $("rec-song").value);
    if (!nameTouched) $("rec-name").value = defaultName(new Date(take.started), folder && folder.name);
    $("rec-song-hint").classList.toggle("hidden", !!folder);
  }

  function renderYoutube() {
    const connected = !!(youtubeSettings && youtubeSettings.connected_at);
    $("rec-youtube-row").classList.toggle("hidden", !connected);
    $("rec-youtube-connect").classList.toggle("hidden", connected);
    let wanted = true;
    try { wanted = localStorage.getItem("yue.rec-youtube") !== "no"; } catch (_) {}
    $("rec-youtube").checked = wanted;
    $("rec-youtube-channel").textContent = connected && youtubeSettings.channel ? `(${youtubeSettings.channel})` : "";
  }

  async function save() {
    if (saving || !take) return;
    const name = $("rec-name").value.trim();
    if (!name) { $("rec-save-error").textContent = "Kayda bir ad ver."; $("rec-name").focus(); return; }
    const own = take, type = baseType(own.mime), blob = new Blob(parts, { type });
    saving = true;
    $("rec-play").pause();
    $("rec-save-error").textContent = "";
    show("saving");
    try {
      uploaded = uploaded || {};   // a retry goes on from what already went through
      if (!uploaded.key) {
        const signed = await api("/uploads", { method: "POST",
          body: JSON.stringify({ filename: `kayit.${extension(own.mime)}`, size: blob.size, content_type: type }) });
        await putWithProgress(signed.url, blob, signed.content_type, (f) => { $("rec-bar").style.width = `${Math.round(f * 95)}%`; });
        uploaded.key = signed.key;
      }
      let folderId = $("rec-song").value;
      if (!folderId) {
        if (!uploaded.folder) {
          const folder = await api("/folders", { method: "POST", body: JSON.stringify({ name: name.slice(0, 80) }) });
          uploaded.folder = folder.id;
          folders = [folder, ...folders.filter((f) => f.id !== folder.id)];
        }
        folderId = uploaded.folder;
      }
      const connected = !!(youtubeSettings && youtubeSettings.connected_at);
      const saved = await api(`/folders/${folderId}/sources`, { method: "POST", body: JSON.stringify({
        upload_key: uploaded.key, name, copyright: $("credit-create").checked, recorded: true, duration: own.seconds,
        youtube: connected && $("rec-youtube").checked }) });
      await store.remove(own.id).catch((error) => console.warn(error));
      forget();
      dialog.close();
      sources = [saved, ...sources.filter((s) => s.id !== saved.id)];
      setView({ type: "folder", id: folderId, tab: "sources" });
      if (!source) selectSource(saved);
      $("sources-block").scrollIntoView({ behavior: "smooth", block: "start" });
      refresh();
      offerUnsaved();
    } catch (error) {
      $("rec-save-error").textContent = `Kaydedilemedi: ${error.message}. Kayıt bu cihazda duruyor, tekrar deneyebilirsin.`;
      show("review");
    } finally {
      saving = false;
    }
  }

  function forget() {
    const audio = $("rec-play");
    if (audio.src) { audio.pause(); URL.revokeObjectURL(audio.src); audio.removeAttribute("src"); }
    take = null;
    parts = [];
    uploaded = null;
  }

  async function discard(again) {
    if (!take || !confirm(again ? "Bu kayıt silinip baştan başlansın mı?" : "Bu kayıt silinsin mi?")) return;
    const id = take.id, folder = take.folder;
    forget();
    if (again) start(folder); else dialog.close();
    await store.remove(id).catch((error) => console.warn(error));
    offerUnsaved();
  }

  // Closing never throws a take away: a running one is stopped and shown, a finished one stays on the
  // device and is offered in the bar above the page.
  function close() {
    if (saving) return;
    if (live && live.recorder) { stop(); return; }
    live = null;
    closed = take && take.id;
    forget();
    dialog.close();
    offerUnsaved();
  }

  async function offerUnsaved() {
    let left = [];
    // A take another tab is recording right now is touched every second.
    try { left = (await store.takes()).filter((t) => t.id === closed || t.touched < Date.now() - 5000); } catch (_) { /* no IndexedDB */ }
    left = left.filter((t) => !(take && t.id === take.id)).sort((a, b) => b.started - a.started);
    const bar = $("rec-unsaved");
    bar.classList.toggle("hidden", !left.length);
    if (!left.length) return;
    const first = left[0];
    $("rec-unsaved-text").textContent = `Kaydedilmemiş ses kaydın var: ${new Date(first.started).toLocaleDateString("tr-TR", { day: "numeric", month: "long" })}, ${clock(first.seconds)}${left.length > 1 ? ` (+${left.length - 1})` : ""}`;
    $("rec-unsaved-open").onclick = async () => {
      if (live || saving || take) return;
      const chunks = await store.chunks(first.id).catch(() => []);
      take = { ...first };
      parts = chunks.map((c) => new Blob([c.data]));
      uploaded = null;
      $("rec-review-note").textContent = "";
      bar.classList.add("hidden");
      review();
    };
  }

  // ---- wiring
  document.querySelectorAll("[data-record]").forEach((button) => button.addEventListener("click", () => {
    start(button.dataset.record === "song" && currentFolder() ? currentFolder().id : null);
  }));
  $("rec-stop").addEventListener("click", () => stop());
  $("rec-pause").addEventListener("click", pause);
  $("rec-retry").addEventListener("click", () => start(folderHint));
  $("rec-close").addEventListener("click", close);
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
  $("rec-again").addEventListener("click", () => discard(true));
  $("rec-delete").addEventListener("click", () => discard(false));
  $("rec-form").addEventListener("submit", (event) => { event.preventDefault(); save(); });
  $("rec-name").addEventListener("input", () => { nameTouched = true; });
  $("rec-song").addEventListener("change", suggestName);
  $("rec-youtube").addEventListener("change", () => { try { localStorage.setItem("yue.rec-youtube", $("rec-youtube").checked ? "yes" : "no"); } catch (_) {} });
  $("rec-youtube-connect").addEventListener("click", () => openYoutubeAccount());

  return { ...pure, start, offerUnsaved, renderYoutube };
})();

if (typeof module !== "undefined") module.exports = Recorder;
