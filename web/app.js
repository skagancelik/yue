"use strict";

const $ = (id) => document.getElementById(id);
const API = "/api";
const STATUS_TEXT = { queued: "Sırada", running: "Düzenleniyor", succeeded: "Hazır", failed: "Hata", cancelled: "İptal" };
const GPU_HOURLY_USD = { "g6.2xlarge": 1.2, "g5.2xlarge": 1.46, "g6e.xlarge": 2.24, "g6.xlarge": 0.98, "g5.xlarge": 1.23 };

let passcode = null;
let source = null;          // selected source for the next job: {id?, key?, name, url, design_id?}
let folders = [];
let sources = [];
let designs = [];            // eser tasarımları: a source's named scores (score, lyrics, layout, tracks)
let jobs = [];
let styles = [];
let gpu = null;
let pollTimer = null;
let view = { type: "folder", id: null, tab: "sources" };   // or {type: "liked"}
let lastFolderId = null;
let uploads = [];                // uploads in flight: {name, fraction, error}

try {
  passcode = localStorage.getItem("yue.passcode");
  view = { ...view, ...(JSON.parse(localStorage.getItem("yue.view")) || {}) };
  folders = JSON.parse(localStorage.getItem("yue.folders")) || [];   // the recorder offers the songs without a connection too
} catch (_) { /* private mode */ }

async function api(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    headers: { "content-type": "application/json", "x-passcode": passcode || "", ...(options.headers || {}) },
  }).catch(() => { throw Object.assign(new Error("sunucuya ulaşılamadı, internet bağlantını kontrol et"), { offline: true }); });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401) { showLogin(body.error); throw new Error(body.error || "Yetkisiz"); }
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function report(error) {
  console.warn(error);
  alert(error.message || String(error));
}

// ---------------------------------------------------------------- auth

function showLogin(message) {
  $("app").classList.add("hidden");
  $("login").classList.remove("hidden");
  $("login-error").textContent = message || "";
  clearTimeout(pollTimer);
}

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  passcode = $("passcode").value.trim();
  try {
    await api("/login", { method: "POST" });
    try { localStorage.setItem("yue.passcode", passcode); } catch (_) {}
    start();
  } catch (error) { $("login-error").textContent = error.message; }
});

function start() {
  $("login").classList.add("hidden");
  $("app").classList.remove("hidden");
  loadStyles();
  const loaded = refresh();
  loaded.then(() => Recorder.offerUnsaved());
  setTimeout(() => Recorder.offerUnsaved(), 6000);   // a take cut off seconds ago still looks like another tab's
  // After the folders are in: a video picked before Google's permission is imported into its folder.
  loaded.then(finishYoutubeConnection).then(loadYoutubeSettings);
}

// ---------------------------------------------------------------- views & folders

function currentFolder() {
  return view.type === "folder" ? folders.find((f) => f.id === view.id) : null;
}

function activeTab() {
  return view.type === "folder" && currentFolder() ? (view.tab === "jobs" ? "jobs" : "sources") : "jobs";
}

function setView(next) {
  view = { tab: view.tab, ...next };
  closeMenus();
  if (view.type === "folder" && view.id) lastFolderId = view.id;
  try { localStorage.setItem("yue.view", JSON.stringify(view)); } catch (_) {}
  if (source && source.folder_id && (!currentFolder() || source.folder_id !== view.id)) clearSource();
  render();
}

function renderSidebar() {
  const list = $("folder-list");
  const items = folders.map((f) => ({ id: f.id, name: f.name, count: jobs.filter((j) => j.folder_id === f.id).length }));
  list.replaceChildren(...items.map((item) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "nav-item" + (view.type === "folder" && view.id === item.id ? " active" : "");
    button.innerHTML = `<span class="nav-icon"><i data-icon="folder"></i></span><span class="nav-name"></span><span class="nav-count"></span>`;
    button.querySelector(".nav-name").textContent = item.name;
    button.querySelector(".nav-count").textContent = item.count || "";
    button.addEventListener("click", () => setView({ type: "folder", id: item.id }));
    return button;
  }));
  const liked = jobs.filter((j) => j.liked).length;
  $("liked-count").textContent = liked || "";
  document.querySelector('.topnav-item[data-top="folders"]').classList.toggle("active", view.type === "folder");
  document.querySelector('.topnav-item[data-top="liked"]').classList.toggle("active", view.type === "liked");
}

document.querySelector('.topnav-item[data-top="liked"]').addEventListener("click", () => setView({ type: "liked" }));
document.querySelector('.topnav-item[data-top="folders"]').addEventListener("click", () => {
  const id = folders.some((f) => f.id === lastFolderId) ? lastFolderId : (folders[0] ? folders[0].id : null);
  setView({ type: "folder", id });
});
document.querySelectorAll(".subtab").forEach((button) => button.addEventListener("click", () => setView({ ...view, tab: button.dataset.tab })));

async function newFolder(name) {
  name = (name || "").trim();
  if (!name) return;
  try {
    const folder = await api("/folders", { method: "POST", body: JSON.stringify({ name }) });
    folders = [folder, ...folders];
    setView({ type: "folder", id: folder.id });
  } catch (error) { report(error); }
}

$("folder-new").addEventListener("click", () => newFolder(prompt("Şarkı adı")));
$("first-folder").addEventListener("submit", (event) => {
  event.preventDefault();
  newFolder($("first-folder-name").value);
  $("first-folder-name").value = "";
});

$("folder-menu-btn").addEventListener("click", (event) => {
  event.stopPropagation();
  closeMenus($("folder-menu-list"));
  const open = $("folder-menu-list").classList.toggle("hidden") === false;
  $("folder-menu-btn").setAttribute("aria-expanded", String(open));
});

$("folder-rename").addEventListener("click", async () => {
  const folder = currentFolder();
  const name = folder && prompt("Yeni ad", folder.name);
  if (!name || !name.trim()) return;
  try {
    const updated = await api(`/folders/${folder.id}`, { method: "PATCH", body: JSON.stringify({ name: name.trim() }) });
    folders = folders.map((f) => (f.id === updated.id ? updated : f));
    render();
  } catch (error) { report(error); }
});

$("folder-delete").addEventListener("click", async () => {
  const folder = currentFolder();
  if (!folder || !confirm(`"${folder.name}" şarkısı ve yüklenen besteleri silinsin mi?`)) return;
  try {
    await api(`/folders/${folder.id}`, { method: "DELETE" });
    folders = folders.filter((f) => f.id !== folder.id);
    sources = sources.filter((s) => s.folder_id !== folder.id);
    designs = designs.filter((d) => d.folder_id !== folder.id);
    setView({ type: "folder", id: folders[0] ? folders[0].id : null });
  } catch (error) { report(error); }
});

// ---------------------------------------------------------------- source selection & upload

const drop = $("drop");
["dragenter", "dragover"].forEach((type) => drop.addEventListener(type, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((type) => drop.addEventListener(type, () => drop.classList.remove("over")));
drop.addEventListener("drop", (event) => {
  event.preventDefault();
  if (event.dataTransfer.files[0]) handleFile(event.dataTransfer.files[0]);
});
$("file").addEventListener("change", (event) => event.target.files[0] && handleFile(event.target.files[0]));
$("file-clear").addEventListener("click", clearSource);

function clearSource() {
  source = null;
  $("file").value = "";
  $("drop-file").classList.add("hidden");
  $("drop-empty").classList.remove("hidden");
  drop.classList.remove("has-file");
  updateCreate();
  renderSources();
}

function showSource(name, url, uploaded) {
  drop.classList.add("has-file");
  $("drop-empty").classList.add("hidden");
  $("drop-file").classList.remove("hidden");
  $("file-name").textContent = name;
  if (url) $("file-preview").src = url;
  $("upload-bar").style.width = uploaded ? "100%" : "0";
}

// The lyrics the timeline editor laid out on a design's notes, when it did: they are what a cover
// is made with (the editor is the reference; the form follows it).
function editorLyrics(design) {
  const at = design && design.lyrics_layout && design.lyrics_layout.at;
  const lyrics = design && (design.lyrics || "").trim();
  return at && lyrics && at.length === LyricsLayout.allSyllables(lyrics).length ? lyrics : null;
}

const sourceDesigns = (item) => designs.filter((d) => d.source_id === item.id).sort((a, b) => a.created_at - b.created_at);
const selectedDesign = () => source && source.design_id && designs.find((d) => d.id === source.design_id);

// The recording itself: the cover is made from the audio (YuE2 extracts the melody).
function selectSource(item) {
  source = { id: item.id, name: item.name, url: item.url, folder_id: item.folder_id };
  showSource(`${item.name} · ses kaydından`, item.url, true);
  if (!$("title").value) $("title").value = item.name.replace(/\.[^.]+$/, "") + " (düzenleme)";
  // A source remembers the style and lyrics it was last used with.
  if (item.style) { $("style").value = item.style; $("style-set").value = ""; $("style-delete").classList.add("hidden"); }
  if (item.lyrics) $("lyrics").value = item.lyrics;
  updateCreate();
  renderSources();
}

// One of its eser tasarımları: the cover is made from that score, its lyrics, layout and tracks.
function selectDesign(item, design) {
  source = { id: item.id, name: item.name, url: item.url, folder_id: item.folder_id, design_id: design.id };
  showSource(`${item.name} · ${design.name}`, item.url, true);
  if (!$("title").value) $("title").value = item.name.replace(/\.[^.]+$/, "") + " (düzenleme)";
  if (item.style) { $("style").value = item.style; $("style-set").value = ""; $("style-delete").classList.add("hidden"); }
  $("lyrics").value = editorLyrics(design) || design.lyrics || item.lyrics || "";
  updateCreate();
  renderSources();
}

function updateDesign(updated) {
  designs = designs.some((d) => d.id === updated.id) ? designs.map((d) => (d.id === updated.id ? updated : d)) : [...designs, updated];
  renderSources();
}

async function saveSourceText(item, style, lyrics, note, copyright) {
  const body = { style, lyrics };
  if (note !== undefined) body.note = note;
  if (copyright !== undefined) body.copyright = copyright;
  const updated = await api(`/sources/${item.id}`, { method: "PATCH", body: JSON.stringify(body) });
  sources = sources.map((s) => (s.id === updated.id ? { ...s, style: updated.style, lyrics: updated.lyrics, note: updated.note, copyright: updated.copyright } : s));
  return updated;
}

// A video (a phone recording, a YouTube Studio download) is uploaded as its sound only: decoded in
// the browser and written as a mono WAV, small enough for the 40 MB limit.
const isVideo = (file) => /^video\//.test(file.type) || /\.(mp4|mov|m4v|3gp|mkv)$/i.test(file.name);

// 16-bit mono PCM WAV of a decoded AudioBuffer (channels averaged).
function monoWav(buffer) {
  const n = buffer.length, rate = buffer.sampleRate, channels = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
  const out = new DataView(new ArrayBuffer(44 + n * 2));
  const text = (at, value) => [...value].forEach((ch, i) => out.setUint8(at + i, ch.charCodeAt(0)));
  text(0, "RIFF"); out.setUint32(4, 36 + n * 2, true); text(8, "WAVE");
  text(12, "fmt "); out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true);
  out.setUint32(24, rate, true); out.setUint32(28, rate * 2, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true);
  text(36, "data"); out.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (const data of channels) v += data[i];
    v = Math.max(-1, Math.min(1, v / (channels.length || 1)));
    out.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return out.buffer;
}

async function soundOf(file) {
  if (!isVideo(file)) return file;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let decoded;
  try {
    let context;
    try { context = new AudioCtx({ sampleRate: 32000 }); } catch (_) { context = new AudioCtx(); }
    decoded = await context.decodeAudioData(await file.arrayBuffer());
    context.close();
  } catch (error) {
    throw new Error("videonun sesi okunamadı (tarayıcı bu biçimi açamadı); sesi ayrı bir dosya olarak yükleyin");
  }
  const blob = new Blob([monoWav(decoded)], { type: "audio/wav" });
  return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".wav", { type: "audio/wav" });
}

async function handleFile(file) {
  $("create-error").textContent = "";
  const folder = currentFolder();
  if (!folder) { $("create-error").textContent = "Önce bir şarkı seç"; return; }
  try { file = await soundOf(file); } catch (error) { $("create-error").textContent = error.message; return; }
  if (file.size > 40 * 1024 * 1024) { $("create-error").textContent = "Dosya en fazla 40 MB olabilir"; return; }
  source = null;
  showSource(file.name, URL.createObjectURL(file), false);
  if (!$("title").value) $("title").value = file.name.replace(/\.[^.]+$/, "") + " (düzenleme)";
  updateCreate();
  try {
    const contentType = file.type || "application/octet-stream";
    const signed = await api("/uploads", {
      method: "POST", body: JSON.stringify({ filename: file.name, size: file.size, content_type: contentType }),
    });
    await putWithProgress(signed.url, file, signed.content_type, (fraction) => {
      $("upload-bar").style.width = `${Math.round(fraction * 95)}%`;
    });
    const saved = await api(`/folders/${folder.id}/sources`, {
      method: "POST", body: JSON.stringify({ upload_key: signed.key, name: file.name, copyright: $("credit-create").checked }),
    });
    sources = [saved, ...sources];
    selectSource(saved);
  } catch (error) {
    $("create-error").textContent = "Yükleme başarısız: " + error.message;
  }
  updateCreate();
}

function putWithProgress(url, file, contentType, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(`S3 ${xhr.status}`)));
    xhr.onerror = () => reject(new Error("ağ hatası"));
    xhr.send(file);
  });
}

function renderUploads() {
  $("upload-list").replaceChildren(...uploads.map((item) => {
    const row = document.createElement("div");
    row.className = "upload-row" + (item.error ? " failed" : "");
    row.innerHTML = `<span class="upload-name"></span><span class="upload-state small"></span><div class="progress"><div></div></div>`;
    row.querySelector(".upload-name").textContent = item.name;
    row.querySelector(".upload-state").textContent = item.error ? item.error : `${Math.round(item.fraction * 100)}%`;
    row.querySelector(".progress > div").style.width = `${Math.round(item.fraction * 100)}%`;
    return row;
  }));
}

async function uploadSources(files) {
  const folder = currentFolder();
  if (!folder || !files.length) return;
  uploads = uploads.filter((u) => !u.error);
  await Promise.all(files.map(async (file) => {
    const entry = { name: file.name, fraction: 0, error: "" };
    uploads.push(entry);
    renderUploads();
    try {
      if (isVideo(file)) file = await soundOf(file);
      if (file.size > 40 * 1024 * 1024) throw new Error("en fazla 40 MB");
      const signed = await api("/uploads", {
        method: "POST", body: JSON.stringify({ filename: file.name, size: file.size, content_type: file.type || "application/octet-stream" }),
      });
      await putWithProgress(signed.url, file, signed.content_type, (fraction) => { entry.fraction = fraction * 0.95; renderUploads(); });
      const saved = await api(`/folders/${folder.id}/sources`, {
        method: "POST", body: JSON.stringify({ upload_key: signed.key, name: file.name, copyright: $("credit-create").checked }),
      });
      sources = [saved, ...sources];
      // One recording dropped with nothing picked yet: it is the one to make a cover from.
      if (files.length === 1 && !source) selectSource(saved);
      uploads = uploads.filter((u) => u !== entry);
    } catch (error) {
      entry.error = "yüklenemedi: " + error.message;
    }
    renderUploads();
    renderSources();
  }));
}

$("source-upload").addEventListener("click", () => $("source-file").click());
$("source-file").addEventListener("change", (event) => { uploadSources([...event.target.files]); event.target.value = ""; });
const sourcesBlock = $("sources-block");
["dragenter", "dragover"].forEach((type) => sourcesBlock.addEventListener(type, (e) => { e.preventDefault(); sourcesBlock.classList.add("over"); }));
["dragleave", "drop"].forEach((type) => sourcesBlock.addEventListener(type, () => sourcesBlock.classList.remove("over")));
sourcesBlock.addEventListener("drop", (event) => { event.preventDefault(); uploadSources([...event.dataTransfer.files]); });

// ---------------------------------------------------------------- YouTube import
// A recording from the user's own YouTube video, by its link (unlisted videos too): the GPU box takes
// its sound and extracts the melody; when the first design is ready it opens in the timeline.
const openWhenReady = new Set(JSON.parse(sessionStorage.getItem("yue-open-when-ready") || "[]"));
const keepOpenWhenReady = () => sessionStorage.setItem("yue-open-when-ready", JSON.stringify([...openWhenReady]));

function showYoutubeForm(on) {
  $("youtube-form").classList.toggle("hidden", !on);
  $("youtube-error").textContent = "";
  if (on) $("youtube-url").focus();
}

$("youtube-open").addEventListener("click", () => {
  const opening = $("youtube-form").classList.contains("hidden");
  showYoutubeForm(opening);
  if (opening) loadYoutubeSettings();
});
$("youtube-cancel").addEventListener("click", () => showYoutubeForm(false));
$("youtube-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const folder = currentFolder();
  if (!folder) return;
  const go = $("youtube-go");
  go.disabled = true;
  $("youtube-error").textContent = "";
  try {
    const result = await api(`/folders/${folder.id}/youtube`, {
      method: "POST",
      body: JSON.stringify({ url: $("youtube-url").value.trim(), name: youtubePickedTitle || undefined,
        copyright: $("credit-create").checked, stop_gpu: $("stop-gpu").checked }),
    });
    youtubePickedTitle = "";
    sources = [result.source, ...sources.filter((s) => s.id !== result.source.id)];
    openWhenReady.add(result.source.id);
    keepOpenWhenReady();
    $("youtube-url").value = "";
    showYoutubeForm(false);
    if (view.tab !== "sources") setView({ ...view, tab: "sources" });
    renderSources();
    refresh();
  } catch (error) {
    $("youtube-error").textContent = error.message;
  } finally {
    go.disabled = false;
  }
});

// The YouTube settings of a pasted link: the cookies the GPU box downloads with (YouTube refuses
// AWS addresses without them). "Videolarım" needs none: it goes through Google Data Portability.
let youtubeSettings = null, youtubePickedTitle = "";

function renderYoutubeSettings() {
  const st = youtubeSettings || {};
  const date = (t) => new Date(t * 1000).toLocaleDateString("tr-TR", { day: "numeric", month: "long" });
  let state = "çerez yok";
  if (st.cookies_at) state = st.cookies_failed_at && st.cookies_failed_at > (st.cookies_ok_at || 0)
    ? `çerezler reddedildi (${date(st.cookies_failed_at)}), yenile` : `çerezler yüklü (${date(st.cookies_at)})`;
  $("youtube-cookie-state").textContent = `· ${state}`;
  $("youtube-cookies-delete").classList.toggle("hidden", !st.cookies_at);
  $("youtube-mine").title = st.connected_at ? "Bağlı kanalının videolarını listele (liste dışı olanlar da)"
    : "Önce YouTube hesabını bağla";
  renderYoutubeAccount();
}

async function loadYoutubeSettings() {
  try { youtubeSettings = await api("/youtube"); renderYoutubeSettings(); } catch (error) { console.warn(error); }
}

$("youtube-cookies-pick").addEventListener("click", () => $("youtube-cookies-file").click());
$("youtube-cookies-file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  $("youtube-settings-msg").textContent = "";
  try {
    youtubeSettings = await api("/youtube/cookies", { method: "PUT", body: JSON.stringify({ text: await file.text() }) });
    $("youtube-settings-msg").textContent = `${youtubeSettings.cookies_count} çerez kaydedildi.`;
    renderYoutubeSettings();
  } catch (error) { $("youtube-settings-msg").textContent = error.message; }
});
$("youtube-cookies-delete").addEventListener("click", async () => {
  if (!confirm("YouTube çerezleri sunucudan silinsin mi? Sonra YouTube'dan indirme çalışmaz.")) return;
  try { youtubeSettings = await api("/youtube/cookies", { method: "DELETE" }); renderYoutubeSettings(); }
  catch (error) { $("youtube-settings-msg").textContent = error.message; }
});
// ---------------------------------------------------------------- YouTube account (uploads)
// The channel recordings are uploaded to. Google sends the browser back here with a code; the API
// exchanges it and keeps the lasting permission on the server, so an upload needs no page open.
let youtubeReturn = null;
const PORTABILITY_PICK = "yue-portability-pick";   // a video picked before Google's archive permission
const dayText = (t) => new Date(t * 1000).toLocaleDateString("tr-TR", { day: "numeric", month: "long" });
const timeText = (t) => new Date(t * 1000).toLocaleString("tr-TR", { weekday: "short", hour: "2-digit", minute: "2-digit" });
{
  const back = new URLSearchParams(location.search);
  if (back.get("state") && (back.get("code") || back.get("error"))) {
    youtubeReturn = { code: back.get("code"), state: back.get("state"), error: back.get("error") };
    history.replaceState(null, "", location.pathname);
  }
}

function youtubeNotice(text, bad) {
  const line = $("youtube-notice");
  line.textContent = text;
  line.classList.toggle("bad", !!bad);
  line.classList.remove("hidden");
  setTimeout(() => line.classList.add("hidden"), 12000);
}

async function finishYoutubeConnection() {
  const back = youtubeReturn;
  youtubeReturn = null;
  if (!back) return;
  let archive = false;
  try { archive = sessionStorage.getItem(PORTABILITY_PICK) !== null; } catch (_) {}
  if (back.error) {
    try { sessionStorage.removeItem(PORTABILITY_PICK); } catch (_) {}
    youtubeNotice(back.error === "access_denied" ? (archive ? "Google arşiv izninden vazgeçildi." : "YouTube bağlantısından vazgeçildi.")
      : `Google bağlantısı: ${back.error}`, true);
    return;
  }
  try {
    youtubeSettings = await api("/youtube/callback", { method: "POST", body: JSON.stringify({ code: back.code, state: back.state }) });
    renderYoutubeSettings();
    if (archive) {
      youtubeNotice(youtubeSettings.portability_until ? `Google arşiv izni verildi (${dayText(youtubeSettings.portability_until)} tarihine kadar).`
        : "Google arşiv izni verildi (tek seferlik: bir sonraki video yeniden izin ister).");
      await resumePortabilityPick();
    } else {
      youtubeNotice(`YouTube bağlandı${youtubeSettings.channel ? `: ${youtubeSettings.channel}` : ""}. Kayıtların artık kanalına liste dışı yüklenebilir.`);
    }
  } catch (error) {
    try { sessionStorage.removeItem(PORTABILITY_PICK); } catch (_) {}
    youtubeNotice(error.message, true);
  }
}

function renderYoutubeAccount() {
  const st = youtubeSettings || {};
  const ready = !!(st.client_id && st.has_secret);
  $("yt-state").textContent = st.connected_at ? `Bağlı${st.channel ? `: ${st.channel}` : ""}`
    : st.connection_lost_at ? "Bağlantı düştü. Yeniden bağlan; uygulama Google'da \"Testing\" durumundaysa bu 7 günde bir olur."
      : ready ? "Henüz bağlı değil." : "Henüz bağlı değil. Önce aşağıdaki Google kurulumunu tamamla.";
  $("yt-connect").disabled = !ready;
  $("yt-connect").querySelector("span").textContent = st.connected_at ? "Başka hesaba bağlan" : "YouTube'a bağlan";
  $("yt-connect").classList.toggle("primary", !st.connected_at);
  $("yt-connect").classList.toggle("ghost", !!st.connected_at);
  $("yt-disconnect").classList.toggle("hidden", !st.connected_at);
  $("yt-redirect").textContent = st.redirect_uri || "";
  if (document.activeElement !== $("yt-client-id")) $("yt-client-id").value = st.client_id || "";
  $("yt-client-secret").placeholder = st.has_secret ? "kayıtlı (değiştirmek için yenisini yapıştır)" : "GOCSPX-…";
  $("dp-state").textContent = st.portability_connected
    ? (st.portability_until ? `İzin var (${dayText(st.portability_until)} tarihine kadar).` : "İzin var (tek seferlik).")
    : st.portability_lost_at ? "İzin bitti; videolar için yeniden izin ver." : "Henüz izin verilmedi. İlk videoyu seçince de sorulur.";
  if (st.archive_at) $("dp-state").textContent += ` Son arşiv: ${timeText(st.archive_at)}${st.archive_state === "running" ? " (hazırlanıyor)" : ""}.`;
  $("dp-connect").disabled = !ready;
  $("dp-connect").querySelector("span").textContent = st.portability_connected ? "İzni yenile" : "Google arşiv izni ver";
  $("dp-disconnect").classList.toggle("hidden", !st.portability_connected);
  Recorder.renderYoutube();
}

async function openYoutubeAccount() {
  $("yt-error").textContent = "";
  $("yt-account").showModal();
  await loadYoutubeSettings();
  $("yt-setup").open = !!youtubeSettings && !(youtubeSettings.client_id && youtubeSettings.has_secret);
}

async function youtubeAccountAction(button, work) {
  button.disabled = true;
  $("yt-error").textContent = "";
  try { await work(); } catch (error) { $("yt-error").textContent = error.message; }
  button.disabled = false;
  renderYoutubeAccount();
}

$("youtube-account").addEventListener("click", openYoutubeAccount);
$("dp-connect").addEventListener("click", () => youtubeAccountAction($("dp-connect"), () => askPortability(null)));
$("dp-disconnect").addEventListener("click", () => youtubeAccountAction($("dp-disconnect"), async () => {
  youtubeSettings = await api("/youtube/portability", { method: "DELETE" });
}));
$("yt-account-close").addEventListener("click", () => $("yt-account").close());
$("yt-connect").addEventListener("click", () => youtubeAccountAction($("yt-connect"), async () => {
  location.href = (await api("/youtube/connect", { method: "POST" })).url;
}));
$("yt-disconnect").addEventListener("click", () => youtubeAccountAction($("yt-disconnect"), async () => {
  if (confirm("YouTube bağlantısı kesilsin mi? Yüklenen videolar kanalında kalır.")) youtubeSettings = await api("/youtube/connect", { method: "DELETE" });
}));
$("yt-save").addEventListener("click", () => youtubeAccountAction($("yt-save"), async () => {
  const secret = $("yt-client-secret").value.trim();
  youtubeSettings = await api("/youtube", { method: "PATCH",
    body: JSON.stringify({ client_id: $("yt-client-id").value.trim(), ...(secret ? { client_secret: secret } : {}) }) });
  $("yt-client-secret").value = "";
  renderYoutubeSettings();
}));

const youtubeSending = (item) => !!item.youtube_upload && ["queued", "running"].includes(item.youtube_upload.status);

// A recording card's YouTube line: on its way, there (the link), or what went wrong.
function renderSourceYoutube(node, item) {
  const up = item.youtube_upload, line = node.querySelector(".source-youtube"), send = node.querySelector(".youtube-send");
  const done = !!up && up.status === "succeeded";
  line.classList.toggle("hidden", !up);
  line.classList.toggle("error", !!up && up.status === "failed");
  if (done) {
    const link = document.createElement("a");
    link.href = up.url;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "YouTube'da aç";
    line.replaceChildren(link, ` · ${PRIVACY_TEXT[up.privacy] || up.privacy}`);
  } else if (up) {
    line.textContent = up.status === "failed" ? up.error : "Video hazırlanıp YouTube'a yükleniyor…";
  }
  // A recording that came from YouTube is already there.
  send.classList.toggle("hidden", done || youtubeSending(item) || !!item.importing || !!item.youtube_url);
  Icons.set(send, "youtube", up ? "Tekrar yükle" : "YouTube'a yükle");
  send.onclick = async () => {
    if (!youtubeSettings || !youtubeSettings.connected_at) { openYoutubeAccount(); return; }
    send.disabled = true;
    try {
      const updated = await api(`/sources/${item.id}/youtube`, { method: "POST" });
      sources = sources.map((s) => (s.id === updated.id ? updated : s));
      renderSources();
      refresh();
    } catch (error) { report(error); }
    send.disabled = false;
  };
}

const PRIVACY_TEXT = { unlisted: "liste dışı", private: "gizli", public: "herkese açık" };
let youtubeList = { next: null, items: [] };

// "Videolarım": the connected channel's uploads, read by the studio with the channel's connection.
async function listYoutubeVideos(more) {
  const button = $("youtube-mine");
  button.disabled = true;
  $("youtube-error").textContent = "";
  try {
    if (!youtubeSettings) await loadYoutubeSettings();
    if (!youtubeSettings || !youtubeSettings.connected_at) {
      openYoutubeAccount();
      throw new Error("Önce YouTube hesabını bağla (YouTube hesabı penceresi)");
    }
    const page = await api(`/youtube/videos${more && youtubeList.next ? `?page=${encodeURIComponent(youtubeList.next)}` : ""}`);
    if (!more) youtubeList = { next: null, items: [] };
    youtubeList.items.push(...page.videos);
    youtubeList.next = page.next || null;
    renderYoutubeVideos();
  } catch (error) {
    $("youtube-error").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

function renderYoutubeVideos() {
  const box = $("youtube-videos");
  const rows = youtubeList.items.map((video) => {
    const row = el("button", "youtube-video");
    row.type = "button";
    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = "";
    img.src = video.thumbnail || "";
    const when = video.published_at ? new Date(video.published_at).toLocaleDateString("tr-TR", { day: "numeric", month: "short", year: "numeric" }) : "";
    row.append(img, el("span", "yt-title", null, video.title || video.id),
      el("span", "muted small", null, [when, PRIVACY_TEXT[video.privacy] || video.privacy].filter(Boolean).join(" · ")));
    row.title = video.privacy === "private" ? "Gizli video: Google arşivi gizli videoları vermez; liste dışı yap"
      : "Google'ın resmi dışa aktarmasıyla al (Data Portability), sesini notaya çıkar";
    row.onclick = () => importViaGoogle(video);
    return row;
  });
  if (!rows.length) rows.push(el("p", "muted small", null, "Kanalında video yok."));
  if (youtubeList.next) {
    const more = el("button", "btn ghost small", null, "Daha fazla");
    more.type = "button";
    more.onclick = () => listYoutubeVideos(true);
    rows.push(more);
  }
  box.replaceChildren(...rows);
  box.classList.remove("hidden");
}

$("youtube-mine").addEventListener("click", () => listYoutubeVideos(false));

// The video itself comes through Google Data Portability: the studio asks Google for an archive of
// the user's videos and follows it on its own (no page needs to stay open). Google asks for its own
// permission once; the pick waits in this tab across that trip to Google.

async function askPortability(pick) {
  try { sessionStorage.setItem(PORTABILITY_PICK, JSON.stringify(pick || {})); } catch (_) {}
  location.href = (await api("/youtube/portability", { method: "POST" })).url;
}

async function importViaGoogle(video, folderId) {
  const folder = folderId ? folders.find((f) => f.id === folderId) : currentFolder();
  if (!folder) return;
  $("youtube-error").textContent = "";
  if (video.privacy === "private") { $("youtube-error").textContent = "Gizli videolar Google arşiviyle gelmiyor; videoyu liste dışı (unlisted) yap."; return; }
  try {
    if (!youtubeSettings) await loadYoutubeSettings();
    if (!youtubeSettings.portability_connected) {
      if (!confirm("Google, videolarını vermek için bir kez ayrı izin istiyor (Data Portability). İzin sayfasında süre olarak 180 gün seç ki her videoda yeniden sormasın. Şimdi Google'a gidilsin mi?")) return;
      await askPortability({ ...video, folder: folder.id });
      return;
    }
    const result = await api(`/folders/${folder.id}/youtube`, {
      method: "POST",
      body: JSON.stringify({ url: `https://youtu.be/${video.id}`, name: (video.title || "").slice(0, 200) || undefined,
        portability: true, published_at: video.published_at || undefined,
        copyright: $("credit-create").checked, stop_gpu: $("stop-gpu").checked }),
    });
    sources = [result.source, ...sources.filter((s) => s.id !== result.source.id)];
    openWhenReady.add(result.source.id);
    keepOpenWhenReady();
    showYoutubeForm(false);
    $("youtube-videos").classList.add("hidden");
    renderSources();
    refresh();
  } catch (error) {
    $("youtube-error").textContent = error.message;
    report(error);
  }
}

// Back from Google's archive permission: carry on with the video picked before it.
async function resumePortabilityPick() {
  let pick = null;
  try { pick = JSON.parse(sessionStorage.getItem(PORTABILITY_PICK) || "null"); sessionStorage.removeItem(PORTABILITY_PICK); } catch (_) {}
  if (pick && pick.id && youtubeSettings && youtubeSettings.portability_connected) await importViaGoogle(pick, pick.folder);
}

// A YouTube import of this session whose melody is out: open its first design in the timeline once.
function openReadyImports() {
  for (const id of [...openWhenReady]) {
    const item = sources.find((s) => s.id === id);
    if (!item || item.transcribe_status === "failed") { openWhenReady.delete(id); continue; }
    if (transcribing(item) || !item.has_score) continue;
    const first = sourceDesigns(item)[0];
    if (!first) continue;
    openWhenReady.delete(id);
    if (currentFolder() && currentFolder().id === item.folder_id && !$("daw").open) {
      openDesignDaw(item, first);
    }
  }
  keepOpenWhenReady();
}

const CREDIT = "Söz & Beste: Serkan Kağan Çelik ©️ Tüm Hakları Saklıdır";

function showCredit(line, on) {
  line.textContent = on ? CREDIT : "";
  line.classList.toggle("hidden", !on);
}

// An arrangement carries the credit of the source song it was made from.
function jobCredit(job) {
  const item = job.source_id && sources.find((s) => s.id === job.source_id);
  return !!(item && item.copyright);
}

function renderSources() {
  const folder = currentFolder();
  if (!folder) return;
  const list = sources.filter((s) => s.folder_id === folder.id);
  $("sources-count").textContent = list.length || "";
  $("sources-empty").classList.toggle("hidden", list.length > 0 || uploads.length > 0);
  const container = $("sources");
  const existing = new Map([...container.children].map((node) => [node.dataset.id, node]));
  container.replaceChildren(...list.map((item) => {
    let node = existing.get(item.id);
    if (!node) {
      node = $("source-tpl").content.firstElementChild.cloneNode(true);
      node.dataset.id = item.id;
    }
    const audio = node.querySelector("audio");
    audio.classList.toggle("hidden", !item.url);
    if (item.url && !audio.getAttribute("src")) audio.src = item.url;
    node.classList.toggle("selected", !!source && source.id === item.id);
    node.querySelector(".source-name").textContent = item.name;
    showCredit(node.querySelector(".source-credit"), item.copyright);
    const used = jobs.filter((j) => j.source_id === item.id).length;
    const saved = item.style || item.lyrics;
    node.querySelector(".source-meta").textContent = [used ? `${used} düzenleme` : "", saved ? "stil ve söz kayıtlı" : "",
      item.youtube_url ? "YouTube'dan" : "", item.recorded ? `stüdyoda kaydedildi${item.duration ? ` (${Recorder.clock(item.duration)})` : ""}` : "", fmtAgo(item.created_at)].filter(Boolean).join(" · ");
    fillSourceScore(node, item);
    renderSourceYoutube(node, item);
    const audioPicked = source && source.id === item.id && !source.design_id;
    const use = node.querySelector(".use");
    Icons.set(use, audioPicked ? "check" : "headphones", audioPicked ? "Seçili" : "Bununla düzenle");
    use.className = `btn small use ${audioPicked ? "ghost" : "primary"}`;
    use.onclick = () => { selectSource(item); window.scrollTo({ top: 0, behavior: "smooth" }); };
    use.disabled = !!item.importing;
    // The notes, designs and the saved text are tools for fixing things by hand: folded away,
    // open only while one of them is in use.
    const more = node.querySelector(".source-advanced");
    const designCount = sourceDesigns(item).length;
    more.querySelector("summary").textContent = `Gelişmiş: nota ve eser tasarımları${designCount ? ` (${designCount})` : ""}`;
    if (item.importing && item.transcribe_status === "failed") more.open = true;   // the error and "Tekrar dene"
    if ((source && source.id === item.id && source.design_id) || node.classList.contains("editing") || (designForm && designForm.sourceId === item.id)) more.open = true;
    renderDesigns(node.querySelector(".designs"), item);
    renderAccompaniments(node, item);
    // Do not overwrite what is being typed while the library refreshes.
    if (!node.classList.contains("editing")) {
      node.querySelector(".src-style").value = item.style || "";
      node.querySelector(".src-lyrics").value = item.lyrics || "";
    }
    const noteLine = node.querySelector(".source-note");
    noteLine.textContent = item.note || "";
    noteLine.classList.toggle("hidden", !item.note);
    if (!node.classList.contains("editing")) {
      node.querySelector(".src-note").value = item.note || "";
      node.querySelector(".src-credit").checked = !!item.copyright;
    }
    node.querySelector(".rename").onclick = async () => {
      const name = prompt("Kayıt adı", item.name);
      if (!name || !name.trim() || name.trim() === item.name) return;
      try {
        const updated = await api(`/sources/${item.id}`, { method: "PATCH", body: JSON.stringify({ name: name.trim() }) });
        sources = sources.map((s) => (s.id === updated.id ? { ...s, name: updated.name } : s));
        renderSources();
      } catch (error) { report(error); }
    };
    node.querySelector(".edit-text").onclick = () => node.classList.toggle("editing");
    node.querySelector(".src-save").onclick = async () => {
      const note = node.querySelector(".src-msg");
      try {
        await saveSourceText(item, node.querySelector(".src-style").value.trim(), node.querySelector(".src-lyrics").value.trim(),
          node.querySelector(".src-note").value.trim(), node.querySelector(".src-credit").checked);
        note.textContent = "Kaydedildi";
        node.classList.remove("editing");
        if (source && source.id === item.id) selectSource(sources.find((s) => s.id === item.id));
        else renderSources();
      } catch (error) { note.textContent = error.message; }
    };
    node.querySelector(".remove").onclick = async () => {
      if (!confirm(`"${item.name}" kaydı silinsin mi? (Düzenlemeler${item.youtube_upload && item.youtube_upload.url ? " ve YouTube'daki video" : ""} kalır.)`)) return;
      try {
        await api(`/sources/${item.id}`, { method: "DELETE" });
        sources = sources.filter((s) => s.id !== item.id);
        if (source && source.id === item.id) clearSource();
        renderSources();
      } catch (error) { report(error); }
    };
    return node;
  }));
}

// Eşlik (Magenta RealTime 3): the model listens to the recording and plays bass / drums / other
// along with it. The recording never comes back mixed in: one WAV per part, lined up with the
// recording (same start, same length), to lay next to the take in any editor.
const ACCOMPANY_PARTS = [["bass", "Bas"], ["drums", "Davul"], ["other", "Diğer (ped, gitar, klavye)"]];
const ACCOMPANY_ROLE_TEXT = { bass: "bas", drums: "davul", other: "diğer" };
const accompanyRoleText = (role) => role.split("+").map((r) => ACCOMPANY_ROLE_TEXT[r] || r).join(" + ");
const accompanying = (item) => (item.accompaniments || []).some((a) => ["queued", "running"].includes(a.status));
const accompanyOpen = new Set();      // source ids whose eşlik panel is open
const accompanyDraft = new Map();     // source id -> { prompt, parts, separate }: kept across redraws

function renderAccompaniments(node, item) {
  const list = item.accompaniments || [];
  const box = node.querySelector(".accompany");
  const button = node.querySelector(".accompany-btn");
  const open = accompanyOpen.has(item.id) || accompanying(item);
  button.disabled = !!item.importing;
  button.onclick = () => {
    if (accompanyOpen.has(item.id)) accompanyOpen.delete(item.id); else accompanyOpen.add(item.id);
    renderSources();
  };
  button.classList.toggle("active", open);
  box.classList.toggle("hidden", !open);
  if (!open) return;
  if (!accompanyDraft.has(item.id)) accompanyDraft.set(item.id, { prompt: "", parts: ["bass", "drums", "other"], separate: true });
  const draft = accompanyDraft.get(item.id);
  // Keep the form while it is being filled in; redraw only the results.
  let form = box.querySelector("form");
  if (!form) {
    form = el("form", "accompany-form");
    const prompt = el("input", "accompany-prompt");
    prompt.type = "text";
    prompt.maxLength = 300;
    prompt.placeholder = "Stil (İngilizce daha iyi): acoustic guitar, warm bass, soft brushed drums";
    prompt.value = draft.prompt;
    prompt.oninput = () => { draft.prompt = prompt.value; };
    const parts = el("div", "accompany-parts");
    for (const [role, label] of ACCOMPANY_PARTS) {
      const check = el("label", "check");
      const input = el("input");
      input.type = "checkbox";
      input.checked = draft.parts.includes(role);
      input.onchange = () => { draft.parts = ACCOMPANY_PARTS.map(([r]) => r).filter((r) => r === role ? input.checked : draft.parts.includes(r)); };
      check.append(input, ` ${label}`);
      parts.append(check);
    }
    const separate = el("label", "check");
    const sepInput = el("input");
    sepInput.type = "checkbox";
    sepInput.checked = draft.separate;
    sepInput.onchange = () => { draft.separate = sepInput.checked; };
    separate.title = "Açık: her parça ayrı geçişte çalınır, ayrı dosya olur (karışımda tam kontrol). Kapalı: seçilenler birlikte, tek dosyada çalınır (birbirine daha sıkı oturur).";
    separate.append(sepInput, " Her parça ayrı dosya");
    parts.append(separate);
    const make = el("button", "btn primary small", null, "Eşlik üret");
    make.type = "submit";
    const note = el("div", "hint muted small");
    note.innerHTML = "Sesin çıktıya karışmaz: her parça ayrı WAV, kayıtla aynı anda başlar ve aynı uzunluktadır. Model: "
      + "<a href=\"https://github.com/magenta/magenta-realtime\" target=\"_blank\" rel=\"noopener\">Magenta RealTime 3</a> (Google DeepMind, CC BY 4.0).";
    form.append(prompt, parts, make, note);
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (!draft.prompt.trim()) { report(new Error("Eşlik için stil yazın")); return; }
      if (!draft.parts.length) { report(new Error("En az bir parça seçin")); return; }
      const roles = draft.separate ? draft.parts : [draft.parts.join("+")];
      make.disabled = true;
      try {
        const result = await api(`/sources/${item.id}/accompany`, { method: "POST",
          body: JSON.stringify({ prompt: draft.prompt.trim(), roles, stop_gpu: $("stop-gpu").checked }) });
        sources = sources.map((s) => (s.id === item.id ? result.source : s));
        renderSources();
        refresh();
      } catch (error) { report(error); }
      make.disabled = false;
    };
    box.append(form, el("div", "accompany-list"));
  }
  form.querySelector("button[type=submit]").disabled = accompanying(item);
  const results = box.querySelector(".accompany-list");
  const existing = new Map([...results.children].map((row) => [row.dataset.key, row]));
  results.replaceChildren(...list.slice().reverse().map((a) => {
    const key = `${a.id}:${a.status}:${a.files.length}`;
    if (existing.has(key)) return existing.get(key);
    const row = el("div", "accompany-item");
    row.dataset.key = key;
    const head = el("div", "accompany-head small");
    const state = a.status === "succeeded" ? `Hazır${a.seconds ? ` · ${a.seconds} sn sürdü` : ""}`
      : a.status === "failed" ? `Olmadı: ${a.error || "bilinmeyen hata"}`
      : a.status === "running" ? (a.message || "Eşlik çalınıyor")
      : `Sırada${gpu && gpu.gpu.state !== "running" ? " · GPU açılıyor (~3 dk)" : ""}`;
    head.append(el("span", null, null, `«${a.prompt}» · ${a.roles.map(accompanyRoleText).join(", ")} · ${fmtAgo(a.at * 1000)}`),
      el("span", `muted${a.status === "failed" ? " error" : ""}`, null, ` · ${state}`));
    if (!["queued", "running"].includes(a.status)) {
      const remove = Icons.set(el("button", "icon-btn danger"), "trash-2");
      remove.type = "button";
      remove.title = "Bu eşliği sil";
      remove.onclick = async () => {
        if (!confirm("Bu eşlik silinsin mi?")) return;
        try {
          const updated = await api(`/sources/${item.id}/accompany/${a.id}`, { method: "DELETE" });
          sources = sources.map((s) => (s.id === item.id ? updated : s));
          renderSources();
        } catch (error) { report(error); }
      };
      head.append(remove);
    }
    row.append(head);
    if (["queued", "running"].includes(a.status)) row.append(Object.assign(el("div", "progress indeterminate"), { innerHTML: "<div></div>" }));
    for (const file of a.files) {
      const line = el("div", "accompany-file");
      const player = el("audio");
      player.controls = true;
      player.preload = "none";
      player.src = file.url;
      const link = Icons.set(el("a", "btn ghost small"), "download", "WAV");
      link.href = file.url;
      link.download = `${item.name} - eşlik ${accompanyRoleText(file.role)}.wav`;
      line.append(el("span", "small", null, accompanyRoleText(file.role)), player, link);
      row.append(line);
    }
    return row;
  }));
}

// The source's score: extract it on its own, follow the extraction, open it in the timeline.
const transcribing = (item) => ["queued", "running"].includes(item.transcribe_status);
const transcribeText = (item) => (item.transcribe_status === "running"
  ? `${item.transcribe_message || "Melodi çıkarılıyor"}`
  : `Nota çıkarma sırada${gpu && gpu.gpu.state !== "running" ? " · GPU açılıyor (~3 dk)" : ""}`);

function scoreSummary(item) {
  if (transcribing(item)) return { text: transcribeText(item), busy: true };
  if (item.transcribe_status === "failed" && !item.has_score) return { text: `Nota çıkarılamadı: ${item.transcribe_error || "bilinmeyen hata"}`, error: true };
  if (!item.has_score) return { text: "Melodi henüz notaya çıkarılmadı. Çıkarınca ilk eser tasarımı ondan oluşur; notayı, sözleri ve izleri orada hazırlarsın." };
  const versions = (item.transcripts || []).length;
  const last = (item.transcripts || [])[versions - 1];
  const by = last ? ` (son çıkarma: ${ORIGIN_TEXT[last.origin] || last.origin})` : "";
  const note = /^Hazır · /.test(item.transcribe_message || "") ? `. ${item.transcribe_message.slice(8)}` : "";
  return { text: `Melodi notaya çıkarıldı${versions > 1 ? `, ${versions} çıkarma` : ""}${by}${note}` };
}

// What a design holds, in one line.
function designSummary(design) {
  const parts = [];
  const total = design.lyrics ? LyricsLayout.allSyllables(design.lyrics).length : 0;
  const at = design.lyrics_layout && design.lyrics_layout.at;
  parts.push(!total ? "söz yok" : at && at.length === total ? `${at.filter((n) => n != null).length}/${total} hece yerleşik` : "heceler henüz yerleştirilmedi");
  if (design.tracks && design.tracks.length) parts.push(`${design.tracks.length} iz`);
  const chords = designChords(design);
  if (chords) parts.push(design.harmony === "free" ? `${chords} akor (gönderilmiyor)` : `${chords} akorla`);
  else if (chords === 0) parts.push("akorsuz");
  const used = jobs.filter((j) => j.design_id === design.id).length;
  if (used) parts.push(`${used} düzenleme`);
  return parts.join(" · ");
}

// The new-design form of one source, kept across redraws: { sourceId, name, start }.
let designForm = null;

// Chords suggested from the design's own melody (Arrange.suggestChords), after asking.
async function suggestChords(design, button) {
  button.disabled = true;
  try {
    const abc = await designAbc(design);
    const out = Arrange.suggestChords(abc);
    if (!out.count) { alert("Bu notada akor önermek için nota yok."); return; }
    const had = ScoreModel.chordLine(ScoreModel.parse(abc)).length;
    const list = ScoreModel.chordLine(ScoreModel.parse(out.abc)).map((c) => c.name);
    const shown = [...new Set(list)].join(", ");
    if (!confirm(`Melodiye göre ${out.count} akor önerildi (ton: ${out.key}; kullanılan akorlar: ${shown}).${had ? ` Tasarımdaki ${had} akorun yerini alır.` : ""}\n\n«${design.name}» eser tasarımına eklensin mi? Notalar, sözler ve hece yerleşimi değişmez. Zaman çizgisinde Akor şeridinde görür, çalarken duyarsın; beğenmezsen Eşlik'i "Akorsuz" yaparsın.`)) return;
    // Chords added on purpose are meant to be heard: the accompaniment follows them (cot=full).
    updateDesign(await api(`/designs/${design.id}`, { method: "PATCH", body: JSON.stringify({ abc: out.abc, harmony: "chords" }) }));
    updateCreate();
  } catch (error) { report(error); }
  finally { button.disabled = false; }
}

// The chords of the newest melody extraction that has any, put into a design (Arrange.borrowChords):
// its notes, lyrics and layout stay; only the chords change.
async function borrowChords(item, design, button) {
  button.disabled = true;
  try {
    const versions = item.transcripts || [];
    let found = null;
    for (let k = versions.length - 1; k >= 0 && !found; k--) {
      const response = await fetch(versions[k].url);
      if (!response.ok) continue;
      const text = await response.text();
      try { if (ScoreModel.chordLine(ScoreModel.parse(text)).length) found = { k, text }; } catch (error) { /* unreadable: try an older one */ }
    }
    if (!found) {
      alert("Bu bestenin melodi çıkarmalarında akor yok. Önce bestede «Yeniden çıkar»a bas (yeni çıkarmalar akorları da alır), bitince tekrar dene.");
      return;
    }
    const out = Arrange.borrowChords(await designAbc(design), found.text);
    const had = ScoreModel.chordLine(ScoreModel.parse(await designAbc(design))).length;
    const [mine, theirs] = out.tempo;
    const tempoNote = Math.abs(mine - theirs) / theirs > 0.02 ? `\n\nDikkat: tempolar farklı (senin notan ${mine}, çıkarma ${theirs} BPM); akorlar ilerledikçe kayabilir, zaman çizgisinde kontrol et.` : "";
    const question = `v${found.k + 1} çıkarmasındaki ${out.count} akor «${design.name}» eser tasarımına eklensin mi?${had ? ` (Tasarımdaki ${had} akorun yerini alır.)` : ""}\n\nNotalar, sözler ve hece yerleşimi değişmez. Her akor çıkarmada başladığı saniyeye, en yakın sekizliğe yerleşir.${out.dropped ? ` Notanın sonundan sonraya düşen ${out.dropped} akor alınmaz.` : ""}${tempoNote}`;
    if (!confirm(question)) return;
    // Chords added on purpose are meant to be heard: the accompaniment follows them (cot=full).
    updateDesign(await api(`/designs/${design.id}`, { method: "PATCH", body: JSON.stringify({ abc: out.abc, harmony: "chords" }) }));
    updateCreate();
  } catch (error) { report(error); }
  finally { button.disabled = false; }
}

// Which model a melody extraction came from.
const ORIGIN_TEXT = { voice: "ses modeli GAME", sheetsage: "SheetSage2", cover: "kapak üretimi" };

function renderDesigns(box, item) {
  const list = sourceDesigns(item);
  const versions = item.transcripts || [];
  box.classList.toggle("hidden", !item.has_score && !list.length);
  if (!item.has_score && !list.length) { box.replaceChildren(); return; }
  const head = el("div", "designs-head");
  const title = el("span", "designs-title", null, "Eser tasarımları");
  title.title = "Kayıttan ayrı, adlandırılmış hazırlıklar: her biri kendi notası, sözü, hece yerleşimi ve izleriyle YuE2'ye gider";
  head.append(title);
  const add = el("button", "btn ghost small", null, "＋ Yeni");
  add.title = "Yeni eser tasarımı: melodi çıkarmasından ya da bir eser tasarımının kopyası olarak";
  add.type = "button";
  add.onclick = () => {
    designForm = designForm && designForm.sourceId === item.id ? null : { sourceId: item.id, name: `Eser tasarımı ${list.length + 1}`, start: list.length ? `copy:${list[list.length - 1].id}` : "transcript:" };
    renderSources();
  };
  head.append(add);
  const rows = list.map((design) => {
    const picked = source && source.design_id === design.id;
    const row = el("div", "design" + (picked ? " selected" : ""));
    const main = el("div", "design-main");
    main.append(el("span", "design-name", null, design.name), el("span", "muted small", null, `${designSummary(design)} · ${design.origin || ""} · ${fmtAgo((design.updated_at || 0) * 1000)}`));
    const actions = el("div", "design-actions");
    const button = (icon, text, title, run, cls = "btn ghost small") => {
      const b = Icons.set(el("button", cls), icon, text);
      b.type = "button";
      b.title = title;
      b.onclick = run;
      actions.append(b);
      return b;
    };
    button("sliders-horizontal", "Aç", "Bu eser tasarımının notasını, hecelerini ve izlerini zaman çizgisinde düzenle", () => openDesignDaw(item, design));
    button("eye", "Önizle", "YuE2'ye gidecek hali: bu eser tasarımından YuE2'ye gönderilecek nota, söz ve stili gör", async () => {
      try { showYuePreview(await prepareDesign(design, $("style").value.trim() || item.style || ""), `${item.name} · ${design.name}`, false); } catch (error) { report(error); }
    });
    button(picked ? "check" : null, picked ? "Seçili" : "Bu tasarımla düzenle", "Düzenleme bu eser tasarımıyla yapılsın", () => { selectDesign(item, design); window.scrollTo({ top: 0, behavior: "smooth" }); },
      "btn small " + (picked ? "ghost" : "primary"));
    // The rest is occasional: chords, name, copy, ABC, delete, under one menu.
    const wrap = el("span", "menu-wrap");
    const open = el("button", "icon-btn menu-btn", null, "⋯");
    open.type = "button";
    open.title = "Diğer işlemler";
    open.setAttribute("aria-haspopup", "true");
    const menu = el("div", "menu design-menu hidden");
    const run = (fn) => (event) => { event.stopPropagation(); closeMenus(); fn(); };
    menu.append(
      menuLabel("Akor ekle (nota ve sözler değişmez)"),
      menuItem("Melodiden öner", run(() => suggestChords(design, open)), "", "music"),
      menuItem(versions.length ? "Kayıttan çıkarılanları al" : "Kayıttan çıkarılanları al (önce nota çıkar)", run(() => borrowChords(item, design, open)), "", "headphones"),
      menuItem("Adını değiştir", run(async () => {
        const name = prompt("Eser tasarımının adı", design.name);
        if (!name || !name.trim() || name.trim() === design.name) return;
        try { updateDesign(await api(`/designs/${design.id}`, { method: "PATCH", body: JSON.stringify({ name: name.trim() }) })); } catch (error) { report(error); }
      }), "", "pencil"),
      menuItem("Kopyasını oluştur", run(async () => {
        try { updateDesign(await api(`/sources/${item.id}/designs`, { method: "POST", body: JSON.stringify({ copy: design.id, name: `${design.name} (kopya)` }) })); } catch (error) { report(error); }
      }), "", "copy"),
      menuItem("ABC indir (sözsüz nota)", run(() => { const a = document.createElement("a"); a.href = design.score_download; a.click(); }), "", "download"),
      menuItem("Sil", run(async () => {
        if (!confirm(`"${design.name}" eser tasarımı silinsin mi? (Ondan yapılmış düzenlemeler kalır.)`)) return;
        try {
          await api(`/designs/${design.id}`, { method: "DELETE" });
          designs = designs.filter((d) => d.id !== design.id);
          if (source && source.design_id === design.id) clearSource();
          renderSources();
        } catch (error) { report(error); }
      }), "danger", "trash-2"),
    );
    open.onclick = (event) => {
      event.stopPropagation();
      const was = menu.classList.contains("hidden");
      closeMenus();
      menu.classList.toggle("hidden", !was);
      open.setAttribute("aria-expanded", String(was));
    };
    wrap.append(open, menu);
    actions.append(wrap);
    row.append(main, actions);
    return row;
  });
  const parts = [head, ...rows];
  if (!list.length) parts.push(el("div", "muted small", null, "Henüz eser tasarımı yok. ＋ ile melodi çıkarmasından bir tane oluştur."));
  if (designForm && designForm.sourceId === item.id) {
    const form = el("form", "design-form");
    const name = el("input");
    name.value = designForm.name;
    name.maxLength = 80;
    name.oninput = () => { designForm.name = name.value; };
    const start = el("select", "small-select");
    start.append(...versions.map((v, k) => new Option(`v${k + 1} melodi çıkarmasından (${ORIGIN_TEXT[v.origin] || v.origin}) · ${fmtStamp(v.at)}${v.active ? " (son kullanılan)" : ""}`, `transcript:${v.id}`)),
      ...list.map((d) => new Option(`«${d.name}» kopyası`, `copy:${d.id}`)));
    if (designForm.start === "transcript:") designForm.start = `transcript:${(versions.find((v) => v.active) || versions[versions.length - 1] || {}).id || ""}`;
    start.value = designForm.start;
    start.onchange = () => { designForm.start = start.value; };
    const make = el("button", "btn primary small", null, "Oluştur");
    const cancel = el("button", "btn ghost small", null, "Vazgeç");
    cancel.type = "button";
    cancel.onclick = () => { designForm = null; renderSources(); };
    form.append(name, start, make, cancel);
    form.onsubmit = async (event) => {
      event.preventDefault();
      const [kind, id] = start.value.split(":");
      const body = { name: name.value.trim() || "Yeni eser tasarımı", [kind === "copy" ? "copy" : "transcript"]: id };
      make.disabled = true;
      try {
        const made = await api(`/sources/${item.id}/designs`, { method: "POST", body: JSON.stringify(body) });
        designForm = null;
        updateDesign(made);
      } catch (error) { report(error); make.disabled = false; }
    };
    parts.push(form);
  }
  box.replaceChildren(...parts);
}

function fillSourceScore(node, item) {
  const line = node.querySelector(".source-score");
  const summary = scoreSummary(item);
  line.textContent = summary.text;
  line.classList.remove("hidden");
  line.classList.toggle("error", !!summary.error);
  node.querySelector(".source-progress").classList.toggle("hidden", !summary.busy);
  // An extraction under way is shown on the card itself, not only inside the folded tools.
  const busy = node.querySelector(".source-busy");
  busy.textContent = summary.busy ? summary.text : "";
  busy.classList.toggle("hidden", !summary.busy);
  if (summary.busy && item.portability_after) busy.textContent += ` (${timeText(item.portability_after)})`;
  const button = node.querySelector(".score-act");
  button.classList.toggle("hidden", !!summary.busy);
  button.disabled = false;
  button.classList.toggle("hidden", !!summary.busy || item.has_score);
  Icons.set(button, "music", item.transcribe_status === "failed" ? "Tekrar dene" : "Notayı çıkar");
  button.title = "Kayıttaki melodiyi SheetSage2 ile notaya çevir; ilk eser tasarımı ondan oluşur (düzenleme yapmaz)";
  button.onclick = () => transcribeSource(item, button);
  const again = node.querySelector(".retranscribe");
  again.classList.toggle("hidden", !!summary.busy || !item.has_score);
  again.disabled = false;
  again.onclick = () => transcribeSource(item, again);
}

async function transcribeSource(item, button) {
  if (button) button.disabled = true;
  try {
    const result = await api(`/sources/${item.id}/transcribe`, { method: "POST", body: JSON.stringify({ stop_gpu: $("stop-gpu").checked }) });
    sources = sources.map((s) => (s.id === item.id ? result.source : s));
    renderSources();
    updateCreate();
    refresh();
  } catch (error) { report(error); if (button) button.disabled = false; }
}

// ---------------------------------------------------------------- style sets

async function loadStyles() {
  try { styles = (await api("/styles")).styles; } catch (error) { console.warn(error); }
  renderStyles();
}

function renderStyles() {
  const select = $("style-set");
  const selected = select.value;
  select.replaceChildren(new Option("Kayıtlı stil seti seç…", ""), ...styles.map((s) => new Option(s.name, s.id)));
  select.value = styles.some((s) => s.id === selected) ? selected : "";
  $("style-delete").classList.toggle("hidden", !select.value);
}

$("style-set").addEventListener("change", () => {
  const set = styles.find((s) => s.id === $("style-set").value);
  if (set) $("style").value = set.style;
  $("style-delete").classList.toggle("hidden", !set);
  updateCreate();
});

$("style-save").addEventListener("click", async () => {
  const style = $("style").value.trim();
  if (!style) { $("create-error").textContent = "Önce stil alanına bir şeyler yaz"; return; }
  const name = prompt("Stil setinin adı", style.split(",")[0].trim());
  if (!name || !name.trim()) return;
  try {
    const saved = await api("/styles", { method: "POST", body: JSON.stringify({ name: name.trim(), style }) });
    styles = [saved, ...styles];
    renderStyles();
    $("style-set").value = saved.id;
    $("style-delete").classList.remove("hidden");
  } catch (error) { report(error); }
});

$("style-delete").addEventListener("click", async () => {
  const set = styles.find((s) => s.id === $("style-set").value);
  if (!set || !confirm(`"${set.name}" stil seti silinsin mi?`)) return;
  try {
    await api(`/styles/${set.id}`, { method: "DELETE" });
    styles = styles.filter((s) => s.id !== set.id);
    renderStyles();
  } catch (error) { report(error); }
});

// ---------------------------------------------------------------- form

document.querySelectorAll(".chip.tag").forEach((button) => button.addEventListener("click", () => {
  const area = $("lyrics");
  const before = area.value.slice(0, area.selectionStart);
  const after = area.value.slice(area.selectionEnd);
  const prefix = before && !before.endsWith("\n\n") ? (before.endsWith("\n") ? "\n" : "\n\n") : "";
  const insert = `${prefix}${button.dataset.tag}\n`;
  area.value = before + insert + after;
  area.focus();
  area.selectionStart = area.selectionEnd = before.length + insert.length;
  updateCreate();
}));

["style", "lyrics", "title"].forEach((id) => $(id).addEventListener("input", updateCreate));
// Whether the form's lyrics are still the timeline's is told under the song as they are typed.
let lyricsCheck = 0;
$("lyrics").addEventListener("input", () => { clearTimeout(lyricsCheck); lyricsCheck = setTimeout(renderSources, 400); });
$("style").addEventListener("input", () => {
  const set = styles.find((s) => s.id === $("style-set").value);
  if (set && set.style !== $("style").value.trim()) { $("style-set").value = ""; $("style-delete").classList.add("hidden"); }
});

function updateCreate() {
  const ready = source && (source.id || source.key) && currentFolder() && $("style").value.trim() && $("lyrics").value.trim();
  $("create").disabled = !ready;
  const variants = Number($("variants").value);
  renderPrep();
  if (!gpu) { $("create-note").textContent = ""; return; }
  const state = gpu.gpu.state;
  const warm = state === "running" && ["ready", "busy"].includes(gpu.worker.state);
  $("create-note").textContent = warm
    ? `GPU açık · düzenleme başına ~1–3 dk`
    : `GPU kapalı · açılış ~3 dk + düzenleme ~1–3 dk${variants > 1 ? ` (${variants} varyasyon birlikte)` : ""}`;
  const design = selectedDesign();
  $("create-note").textContent += design ? ` · eser tasarımı «${design.name}» ile` : " · kayıttan";
  if (chosenModel() === "ace") {
    $("create-note").textContent += " · ACE-Music";
    if (gpu.worker.ace_ready === false && warm) $("create-note").textContent += " (bu GPU'da henüz kurulu değil; kurulum açılışta yapılır)";
    else if (gpu.worker.engine !== "ace" && warm) $("create-note").textContent += " (model değişecek, +1–2 dk)";
  }
  if (instrumentalChosen()) $("create-note").textContent += design ? " · enstrümantal (söz gitmez)" : " · enstrümantal için eser tasarımı seç";
  // A setting changed from its default is said here, so the folded Ayarlar hide nothing that matters.
  if (instrumentalChosen() || ($("cfg-scale").value && chosenModel() !== "ace") || $("seed").value) $("create-advanced").open = true;
}

const selectedItem = () => source && source.id && sources.find((s) => s.id === source.id);

// The steps around the selected source: extract its score on its own, prepare it in the timeline,
// see what YuE2 will get; or do it all at once with the main button.
function renderPrep() {
  const item = selectedItem();
  $("prep").classList.toggle("hidden", !item);
  Icons.set($("create"), "mic", "Düzenleme yap");
  if (!item) return;
  const design = selectedDesign();
  const busy = transcribing(item);
  const lines = [];
  if (!design) {
    lines.push("Kayıttan, tek adımda: melodi kayıttan alınır, sözler söylediğin yerlere otomatik yerleşir, sözsüz ara melodileri enstrüman çalar.");
    if (busy) lines.push(`${transcribeText(item)}.`);
  } else {
    lines.push(`Eser tasarımı «${design.name}»: ${designSummary(design)}`);
    const chords = designChords(design);
    const lyrics = $("lyrics").value.trim(), edited = editorLyrics(design);
    if (edited && lyrics && lyrics !== edited) lines.push('<span class="warn">Formdaki söz eser tasarımındakinden farklı. Düzenleme eser tasarımındaki sözle ve hece yerleşimiyle yapılır. Formdakini kullanmak istiyorsan "Eser tasarımını aç" ile aç (formdaki söz açılır), hecelerini yerleştirip kaydet.</span>');
    else if (edited) lines.push("Nota, söz, hece yerleşimi, hecesiz ölçüler (enstrümana verilir), bölüm adları ve izler eser tasarımından alınıp YuE2'nin okuyacağı notaya, söze ve stile çevrilecek.");
    else if (lyrics) lines.push('<span class="warn">Bu söz eser tasarımında henüz notaya yerleştirilmedi; heceler melodiye otomatik yerleştirilecek. "Eser tasarımını aç" ile açıp kontrol edip kaydetmen önerilir.</span>');
  }
  $("prep-state").innerHTML = lines.map((l) => `<div>${l.startsWith("<span") ? l : escapeHtml(l)}</div>`).join("");
  const chordCount = design ? designChords(design) : null;
  $("prep-harmony").classList.toggle("hidden", !chordCount);
  if (chordCount) {
    $("prep-harmony-count").textContent = `Notada ${chordCount} akor var.`;
    $("prep-harmony-select").value = design.harmony === "free" ? "free" : "chords";
  }
  $("prep-progress").classList.toggle("hidden", !busy);
  $("prep-daw").classList.toggle("hidden", !design);
  $("prep-preview").classList.toggle("hidden", !design);
}

function escapeHtml(text) {
  return text.replace(/[<&>"]/g, (ch) => ({ "<": "&lt;", "&": "&amp;", ">": "&gt;", '"': "&quot;" })[ch]);
}

$("prep-harmony-select").addEventListener("change", () => {
  const design = selectedDesign();
  if (design) setHarmony(design, $("prep-harmony-select").value);
});
$("prep-daw").addEventListener("click", () => {
  const item = selectedItem(), design = selectedDesign();
  if (!item || !design) return;
  // What is typed in the form is what gets laid out; unsaved lyrics are offered to the timeline.
  const lyrics = $("lyrics").value.trim();
  openDesignDaw(item, design, lyrics && lyrics !== (design.lyrics || "").trim() ? lyrics : design.lyrics || "");
});
$("prep-preview").addEventListener("click", async () => {
  const item = selectedItem(), design = selectedDesign();
  if (!item || !design) return;
  try {
    const compiled = await prepareDesign(design, $("style").value.trim(), $("lyrics").value.trim());
    showYuePreview(compiled, `${item.name} · ${design.name}`, false);
  } catch (error) { $("create-error").textContent = `Önizleme hazırlanamadı: ${error.message}`; }
});

// A design's score with its lyrics laid on it and its tracks, as YuE2 will get it (arrange.js).
const scoreTexts = new Map();   // design id + its last change → abc
async function designAbc(design) {
  const key = design.id + ":" + (design.updated_at || "");
  if (!scoreTexts.has(key)) {
    const response = await fetch(design.score_url);
    if (!response.ok) throw new Error(`eser tasarımının notası alınamadı (${response.status})`);
    scoreTexts.set(key, await response.text());
  }
  return scoreTexts.get(key);
}

// The timeline editor is the reference: the design's laid-out lyrics win over the form's.
const instrumentalChosen = () => $("gen-kind").value === "instrumental";

async function prepareDesign(design, style, lyrics = "", instrumental = instrumentalChosen()) {
  const abc = await designAbc(design);
  let map = null, melisma = null;
  const edited = editorLyrics(design);
  if (edited) {
    lyrics = edited;
    try { map = Timeline.mapFromOnsets(Timeline.build(abc), design.lyrics_layout.at); } catch (error) { map = null; }
    melisma = design.lyrics_layout.melisma || null;
  } else lyrics = lyrics || design.lyrics || "";
  // An instrumental plays the notes as written: no syllables to fit them to.
  const compiled = Arrange.compile({ abc, lyrics, map, melisma, tracks: design.tracks || [], style, chords: design.harmony !== "free", options: instrumental ? { fit: false, instrumentalParts: false } : { phraseLines: chosenModel() !== "ace" } });
  return Arrange.forModel(instrumental ? Arrange.instrumentalVersion(compiled) : compiled, chosenModel());
}

// The song model chosen in the form (Arrange.forModel, worker/ace.py); remembered on this browser.
function chosenModel() { return $("model").value === "ace" ? "ace" : "yue2"; }
function modelTo(model) { return model === "ace" ? "ACE-Music'e" : "YuE2'ye"; }
try { const saved = localStorage.getItem("yue.model"); if (saved === "ace" || saved === "yue2") $("model").value = saved; } catch (_) {}
function renderModel() {
  const ace = chosenModel() === "ace";
  $("model-hint").classList.toggle("hidden", !ace);
  for (const node of document.querySelectorAll(".model-to")) node.textContent = modelTo(chosenModel());
  // Stile bağlılık is YuE2's cfg_scale; ACE-Music keeps its own evaluated setting.
  $("cfg-scale").disabled = ace;
  $("cfg-scale").title = ace ? "ACE-Music'te kullanılmaz (modelin kendi ayarı geçerli)" : "YuE2 stil metnine ve söze ne kadar sıkı uysun (cfg_scale)";
}
$("model").addEventListener("change", () => {
  try { localStorage.setItem("yue.model", chosenModel()); } catch (_) {}
  renderModel();
  updateCreate();
});
renderModel();

// How many chords a design's score has (null until its score is read; the panels redraw then).
const chordCounts = new Map();   // design id + its last change → count
function designChords(design) {
  const key = design.id + ":" + (design.updated_at || "");
  if (chordCounts.has(key)) return chordCounts.get(key);
  chordCounts.set(key, null);
  designAbc(design).then((abc) => {
    let count = 0;
    try { count = ScoreModel.chordLine(ScoreModel.parse(abc)).length; } catch (error) { count = 0; }
    chordCounts.set(key, count);
    renderSources();
    renderPrep();
  }).catch(() => chordCounts.set(key, 0));
  return null;
}

async function setHarmony(design, harmony) {
  try { updateDesign(await api(`/designs/${design.id}`, { method: "PATCH", body: JSON.stringify({ harmony }) })); updateCreate(); } catch (error) { report(error); }
}

function showYuePreview(compiled, title, unsaved) {
  if (!compiled.model) compiled = Arrange.forModel(compiled, chosenModel());
  const ace = compiled.model === "ace";
  $("yp-title").textContent = `${modelTo(compiled.model)} gidecekler · ${title}`;
  $("yp-report").replaceChildren(...(compiled.report.length ? compiled.report : [{ kind: "ok", text: "Notada değiştirilecek bir şey yok." }]).map((r) => {
    const line = document.createElement("div");
    line.className = r.kind;
    Icons.set(line, r.kind === "warn" ? "triangle-alert" : "check", r.text);
    return line;
  }));
  $("yp-structure").replaceChildren(...compiled.structure.map((run) => {
    const chip = document.createElement("span");
    chip.className = run.sung ? "sung" : "";
    chip.append(`${run.label || "adsız"} `, Icons.node(run.sung ? "mic" : "piano"), ` ${run.from + 1}–${run.to + 1}`);
    chip.title = `ölçü ${run.from + 1}–${run.to + 1}: ${run.sung ? "söylenen" : "yalnız enstrüman"}`;
    return chip;
  }));
  $("yp-style").textContent = compiled.style || "(stil boş)";
  $("yp-lyrics").textContent = compiled.lyrics || "(söz yok)";
  $("yp-abc").textContent = compiled.abc;
  // Besides these three the worker sends the planning mode (cot: "full" when the score carries
  // chords, else "melody"; see worker/agent.py) and the seed of each variant.
  const seed = $("seed").value === "" ? null : Number($("seed").value), variants = Number($("variants").value);
  const cfg = ace || $("cfg-scale").value === "" ? null : Number($("cfg-scale").value);
  const seeds = seed == null ? "rastgele" : Array.from({ length: variants }, (_, k) => seed + k * 7919).join(", ");
  $("yp-request").replaceChildren(...(ace ? [
    ["model", "ACE-Music V1 Flash: stil = caption, sözler, nota (score) olduğu gibi; tempo, ton ve ölçü notanın başlığından, süre notanın uzunluğundan"],
    ["akorlar", compiled.chords ? `notadaki ${compiled.chords} akor gidiyor, eşlik onlara göre çalınır` : "nota akorsuz gidiyor, eşliği ACE-Music kurar"],
    ["tohum (seed)", `${seeds}${variants > 1 ? ` (${variants} varyasyon, her biri ayrı istek)` : ""}`],
    ["stil + söz", `${compiled.textLength} / ${Arrange.ACE_TEXT} karakter`], ["nota", `${compiled.abc.split("\n").length} satır`],
  ] : [
    ["model", "YuE2"],
    ["mod (cot)", compiled.cot === "full"
      ? `full: YuE2 bu melodiyi söyler/çalar, eşliği notadaki ${compiled.chords} akora göre çalar (enstrümanları stil belirler)`
      : "melody: YuE2 bu melodiyi söyler/çalar, eşliği (akorları, enstrümanları) kendisi uydurur"],
    ["stile bağlılık (cfg_scale)", cfg == null ? "normal (YuE2 varsayılanı, 1.0)" : `${cfg}: stil ve söz daha sıkı uygulanır; üretim daha yavaş`],
    ["tohum (seed)", `${seeds}${variants > 1 ? ` (${variants} varyasyon, her biri ayrı istek)` : ""}`],
    ["stil", `${compiled.style.length} karakter`], ["söz", `${compiled.lyrics.length} karakter`], ["nota", `${compiled.abc.split("\n").length} satır`],
  ]).map(([k, v]) => { const row = document.createElement("div"); row.append(Object.assign(document.createElement("b"), { textContent: `${k}: ` }), v); return row; }));
  previewRequest = ace
    ? { caption: compiled.style, lyrics: compiled.lyrics, score: compiled.abc, seed }
    : { style: compiled.style, lyrics: compiled.lyrics, abc: compiled.abc, cot: compiled.cot, seed, ...(cfg == null ? {} : { cfg_scale: cfg }) };
  $("yp-copied").textContent = "";
  $("yp-json").classList.add("hidden");
  $("yp-note").textContent = (compiled.style.length > 2000 ? "Stil 2000 karakterden uzun; kısaltman gerekir. " : "")
    + (unsaved ? "Kaydedilmemiş değişiklikler de dahil. " : "")
    + "Düzenleme yap'a basınca bunlar gönderilir; bestenin kendi notası değişmez.";
  $("yue-preview").showModal();
}
let previewRequest = null;
$("yp-copy").addEventListener("click", async () => {
  const text = JSON.stringify(previewRequest, null, 2);
  $("yp-json").classList.add("hidden");
  try {
    await navigator.clipboard.writeText(text);
    $("yp-copied").textContent = "Kopyalandı.";
    return;
  } catch (_) { /* the older way, then by hand */ }
  const box = $("yp-json");
  box.value = text;
  box.classList.remove("hidden");
  box.focus();
  box.select();
  let copied = false;
  try { copied = document.execCommand("copy"); } catch (_) { copied = false; }
  $("yp-copied").textContent = copied ? "Kopyalandı." : "Tarayıcı panoya yazmaya izin vermedi; aşağıda seçili duruyor, ⌘C ile kopyala.";
  if (copied) box.classList.add("hidden");
});
$("yp-close").addEventListener("click", () => $("yue-preview").close());
$("yue-preview").addEventListener("click", (event) => { if (event.target === $("yue-preview")) $("yue-preview").close(); });
$("variants").addEventListener("change", updateCreate);
// The lyric check listens to the separated vocals: without the split there is nothing to hear.
$("auto-stems").addEventListener("change", () => { $("lyric-check").disabled = !$("auto-stems").checked; });
$("gen-kind").addEventListener("change", updateCreate);

$("create").addEventListener("click", async () => {
  $("create-error").textContent = "";
  $("create").disabled = true;
  try {
    const seed = $("seed").value === "" ? undefined : Number($("seed").value);
    const body = {
      folder_id: currentFolder().id, title: $("title").value.trim() || (source.name || "").replace(/\.[^.]+$/, ""),
      style: $("style").value.trim(), lyrics: $("lyrics").value.trim(),
      variants: Number($("variants").value), seed, stems: $("auto-stems").checked,
      stop_gpu: $("stop-gpu").checked, model: chosenModel(),
    };
    if ($("lyric-check").checked && $("auto-stems").checked && !instrumentalChosen()) body.lyric_check = true;
    if ($("cfg-scale").value !== "" && body.model !== "ace") body.cfg_scale = Number($("cfg-scale").value);
    if (source.id) body.source_id = source.id;
    else { body.upload_key = source.key; body.source_name = source.name; }
    // An eser tasarımı: its score sent prepared (lyrics laid on it, unsung bars to the instrument,
    // sections named after the lyrics, tracks in the style). Without one Turbo works from the audio.
    const design = selectedDesign();
    if (instrumentalChosen() && !design) throw new Error("Enstrümantal için bir eser tasarımı seç (\"Bununla düzenle\"); melodi ve akorlar ondan alınır");
    if (design) {
      body.design_id = design.id;
      const compiled = await prepareDesign(design, body.style, body.lyrics);
      if (compiled.style.length > 2000) throw new Error("İzlerle birlikte stil 2000 karakteri aşıyor; stili ya da iz açıklamalarını kısalt");
      if (compiled.model === "ace" && compiled.textLength > Arrange.ACE_TEXT) throw new Error(`ACE-Music stil ve sözü birlikte en çok ${Arrange.ACE_TEXT} karakter okur; bu istek ${compiled.textLength} karakter. Sözü ya da stili kısalt`);
      Object.assign(body, { abc: compiled.abc, lyrics: compiled.lyrics, style: compiled.style, style_base: body.style,
        lyrics_layout: { at: compiled.at, ...(compiled.melisma ? { melisma: compiled.melisma } : {}) }, cot: compiled.cot });
      // Nothing is sung, so there is nothing to separate.
      if (compiled.instrumental) Object.assign(body, { instrumental: true, stems: false, lyrics_layout: undefined });
    }
    const result = await api("/jobs", { method: "POST", body: JSON.stringify(body) });
    jobs = [...result.jobs, ...jobs];
    // The recording remembers the style and lyrics it was last made with, so the next cover from it
    // starts from them; no separate save step.
    const item = !design && selectedItem();
    if (item && (item.style !== body.style || item.lyrics !== body.lyrics)) saveSourceText(item, body.style, body.lyrics).catch((error) => console.warn(error));
    view = { ...view, tab: "jobs" };
    try { localStorage.setItem("yue.view", JSON.stringify(view)); } catch (_) {}
    window.scrollTo({ top: 0 });
    render();
    refresh();
  } catch (error) {
    $("create-error").textContent = error.message;
  }
  updateCreate();
});

// ---------------------------------------------------------------- library

function hue(text) {
  let h = 0;
  for (const c of text || "") h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function fmtDuration(seconds) {
  if (!seconds && seconds !== 0) return "";
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function fmtAgo(epochMs) {
  const diff = Date.now() / 1000 - epochMs / 1000;
  if (diff < 60) return "az önce";
  if (diff < 3600) return `${Math.floor(diff / 60)} dk önce`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} sa önce`;
  return new Date(epochMs).toLocaleDateString("tr-TR");
}

function visibleJobs() {
  if (view.type === "liked") return jobs.filter((j) => j.liked);
  return jobs.filter((j) => j.folder_id === view.id);
}

function render() {
  // Fall back to a real folder when the remembered one is gone.
  if (view.type === "folder" && !currentFolder()) {
    view = folders[0] ? { type: "folder", id: folders[0].id } : { type: "folder", id: null };
  }
  const folder = currentFolder();
  const tab = activeTab();
  const onboarding = !folders.length && view.type !== "liked";
  $("no-folder").classList.toggle("hidden", !onboarding);
  document.querySelector(".library").classList.toggle("hidden", onboarding);
  const showCreate = !!folder && tab === "sources";
  $("create-panel").classList.toggle("hidden", !showCreate);
  document.querySelector(".layout").classList.toggle("single", !showCreate);
  $("shell").classList.toggle("no-side", view.type === "liked");
  document.querySelector(".sidebar").classList.toggle("hidden", view.type === "liked");
  $("create-folder-name").textContent = folder ? folder.name : "";
  Icons.set($("view-title"), view.type === "liked" ? "heart" : null, view.type === "liked" ? "Beğendiklerim" : folder ? folder.name : "");
  $("subtabs").classList.toggle("hidden", !folder);
  document.querySelectorAll(".subtab").forEach((b) => {
    const on = b.dataset.tab === tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  });
  $("sources-block").classList.toggle("hidden", !(folder && tab === "sources"));
  $("jobs-block").classList.toggle("hidden", tab !== "jobs");
  $("jobs-head").classList.toggle("hidden", !!folder);
  $("jobs-title").textContent = "Beğenilen düzenlemeler";
  $("folder-menu").classList.toggle("hidden", !folder);
  $("empty-text").textContent = view.type === "liked"
    ? "Henüz beğendiğin düzenleme yok. Bir düzenlemedeki kalp ikonuna dokun."
    : folder ? "Bu şarkıda henüz düzenleme yok. Yüklenen Besteler sekmesinden bir beste seçip düzenleme yap." : "";
  renderSidebar();
  renderSources();
  renderJobs();
  updateCreate();
}

function renderJobs() {
  const container = $("jobs");
  const list = visibleJobs();
  $("empty").classList.toggle("hidden", list.length > 0);
  $("lib-count").textContent = list.length ? `${list.length} kayıt` : "";
  $("jobs-count").textContent = view.type === "folder" && currentFolder() ? (list.length || "") : "";

  const existing = new Map([...container.children].map((node) => [node.dataset.id, node]));
  const fragment = document.createDocumentFragment();
  for (const job of list) {
    let node = existing.get(job.id);
    if (!node) node = $("job-tpl").content.firstElementChild.cloneNode(true);
    fillJob(node, job);
    fragment.appendChild(node);
  }
  container.replaceChildren(fragment);
  syncPlayIcons();
  updatePlayerBar();
}

function menuOpen(menu) { return !menu.classList.contains("hidden"); }

function closeMenus(except) {
  document.querySelectorAll(".menu").forEach((menu) => {
    if (menu === except) return;
    menu.classList.add("hidden");
    const button = menu.parentElement.querySelector(".menu-btn");
    if (button) button.setAttribute("aria-expanded", "false");
  });
}
document.addEventListener("click", () => closeMenus());
document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeMenus(); });

function menuItem(label, onClick, cls = "", icon = null) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "menu-item " + cls;
  Icons.set(button, icon, label);
  button.onclick = onClick;
  return button;
}

function menuLabel(text) {
  const label = document.createElement("div");
  label.className = "menu-label";
  label.textContent = text;
  return label;
}

function buildJobMenu(node, job, active) {
  const menu = node.querySelector(".job-menu");
  const button = node.querySelector(".job-menu-btn");
  button.onclick = (event) => {
    event.stopPropagation();
    closeMenus(menu);
    const open = menu.classList.toggle("hidden") === false;
    button.setAttribute("aria-expanded", String(open));
  };
  if (menuOpen(menu)) return;   // do not rebuild under the user's cursor
  const items = [];
  const downloads = [
    ["Şarkı · MP3", job.mp3_download], ["Şarkı · FLAC", job.flac_download],
    ["Altyapı · MP3", job.instrumental_mp3_download], ["Altyapı · FLAC", job.instrumental_download],
    ["Vokal · FLAC", job.vocals_download], ["Nota (ABC)", job.abc_download],
  ].filter(([, url]) => url);
  if (downloads.length) {
    items.push(menuLabel("İndir"));
    for (const [label, url] of downloads) {
      const link = document.createElement("a");
      link.className = "menu-item";
      link.href = url;
      link.rel = "noopener";
      Icons.set(link, "download", label);
      items.push(link);
    }
  }
  items.push(menuItem("Tekrar kullan", () => reuse(job), "", "refresh-cw"));
  const targets = folders.filter((f) => f.id !== job.folder_id);
  if (targets.length) {
    items.push(menuLabel("Şarkıya taşı"));
    for (const folder of targets) {
      items.push(menuItem(folder.name, async () => {
        try {
          const updated = await api(`/jobs/${job.id}`, { method: "PATCH", body: JSON.stringify({ folder_id: folder.id }) });
          jobs = jobs.map((j) => (j.id === job.id ? updated : j));
          render();
        } catch (error) { report(error); }
      }, "", "folder"));
    }
  }
  const divider = document.createElement("div");
  divider.className = "menu-divider";
  items.push(divider);
  if (active) {
    items.push(menuItem("İptal et", async () => { await api(`/jobs/${job.id}/cancel`, { method: "POST" }); refresh(); }, "danger"));
  } else {
    items.push(menuItem("Sil", async () => {
      if (!confirm(`"${job.title}" silinsin mi?`)) return;
      try {
        await api(`/jobs/${job.id}`, { method: "DELETE" });
        jobs = jobs.filter((j) => j.id !== job.id);
        render();
      } catch (error) { report(error); }
    }, "danger", "trash-2"));
  }
  menu.replaceChildren(...items);
}

function fillNote(node, job) {
  const line = node.querySelector(".job-note");
  const area = node.querySelector(".note-editor");
  const editing = !area.classList.contains("hidden");
  if (editing) return;
  line.textContent = job.note || "+ Not ekle";
  line.classList.toggle("no-note", !job.note);
  const startEdit = () => {
    area.value = job.note || "";
    area.classList.remove("hidden");
    line.classList.add("hidden");
    area.focus();
  };
  line.onclick = startEdit;
  line.onkeydown = (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); startEdit(); } };
  line.classList.remove("hidden");
  const finish = async (save) => {
    if (area.classList.contains("hidden")) return;   // already finished (blur fires after we hide the field)
    const value = area.value.trim();
    area.classList.add("hidden");
    line.classList.remove("hidden");
    if (!save || value === (job.note || "")) return;
    try {
      const updated = await api(`/jobs/${job.id}`, { method: "PATCH", body: JSON.stringify({ note: value }) });
      jobs = jobs.map((j) => (j.id === job.id ? updated : j));
      render();
    } catch (error) { report(error); }
  };
  area.onkeydown = (event) => {
    if (event.key === "Escape") { event.stopPropagation(); finish(false); }
    else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { finish(true); }
  };
  area.onblur = () => finish(true);
}

function fillJob(node, job) {
  node.dataset.id = job.id;
  const h = hue(job.title + job.style);
  node.querySelector(".art").style.background = `linear-gradient(135deg, hsl(${h} 80% 60%), hsl(${(h + 60) % 360} 70% 45%))`;
  node.querySelector(".job-title").textContent = job.title + (job.variant > 1 ? ` · v${job.variant}` : "");
  node.querySelector(".job-style").textContent = job.style;
  node.querySelector(".job-style").title = job.style;
  const dur = node.querySelector(".dur");
  dur.textContent = job.duration ? fmtDuration(job.duration) : "";
  dur.classList.toggle("hidden", !job.duration);
  const badge = node.querySelector(".badge");
  badge.className = `badge ${job.status}`;
  badge.textContent = STATUS_TEXT[job.status] || job.status;
  badge.classList.toggle("hidden", job.status === "succeeded");   // "Hazır" is the normal state; the duration pill says enough

  const folder = folders.find((f) => f.id === job.folder_id);
  const folderLine = node.querySelector(".job-folder");
  folderLine.classList.toggle("hidden", view.type !== "liked" || !folder);
  Icons.set(folderLine, folder ? "folder" : null, folder ? folder.name : "");

  const like = node.querySelector(".like");
  Icons.set(like, "heart");
  like.classList.toggle("on", !!job.liked);
  like.setAttribute("aria-pressed", String(!!job.liked));
  like.title = job.liked ? "Beğeniyi kaldır" : "Beğen";
  like.onclick = async () => {
    const liked = !job.liked;
    job.liked = liked;
    render();
    try {
      await api(`/jobs/${job.id}`, { method: "PATCH", body: JSON.stringify({ liked }) });
    } catch (error) {
      job.liked = !liked;
      render();
      report(error);
    }
  };

  const active = job.status === "queued" || job.status === "running";
  node.querySelector(".job-progress").classList.toggle("hidden", !active);
  if (active) {
    const started = job.started_at || job.created_at / 1000;
    const elapsed = Math.max(0, Math.floor(Date.now() / 1000 - started));
    let stage = job.message || job.stage || "";
    if (job.status === "queued" && gpu && gpu.worker && gpu.worker.message && gpu.gpu.state !== "stopped") {
      stage = `Sırada · ${gpu.worker.message}`;
    }
    node.querySelector(".stage").textContent = `${stage} · geçen süre ${fmtDuration(elapsed)}`;
  }

  const playButton = node.querySelector(".art-play");
  playButton.classList.toggle("hidden", !job.mp3_url);
  node.querySelector(".art-note").classList.toggle("hidden", !!job.mp3_url);
  playButton.onclick = () => playJob(job);

  fillStems(node, job);
  fillLyricCheck(node, job);
  fillNote(node, job);
  node.querySelector(".lyrics-btn").onclick = () => openLyrics(job);
  showCredit(node.querySelector(".job-credit"), jobCredit(job));
  const scoreButton = node.querySelector(".score-btn");
  scoreButton.classList.toggle("hidden", !job.abc_download);
  scoreButton.onclick = () => openScore(job);

  const error = node.querySelector(".job-error");
  error.classList.toggle("hidden", !job.error);
  error.textContent = job.error || "";
  const from = job.design_name ? ` · eser tasarımı «${job.design_name}»${job.cot === "full" ? " · akorlarıyla" : ""}`
    : { prepared: " · hazırlanmış nota", edited: " · düzeltilmiş nota", transcript: " · çıkarılmış nota", auto: " · ses kaydından, sözler otomatik yerleşti" }[job.score_from] || (job.status ? " · ses kaydından" : "");
  const meta = node.querySelector(".meta");
  meta.textContent = fmtAgo(job.created_at) + (job.model === "ace" ? " · ACE-Music" : "") + from + (job.instrumental ? " · enstrümantal" : "") + (job.cfg_scale ? ` · stile bağlılık ${job.cfg_scale}` : "");
  if (job.seed != null) {
    // The seed, to make the same arrangement again with one setting changed.
    const seed = document.createElement("button");
    seed.type = "button";
    seed.className = "seed-link";
    seed.textContent = `seed ${job.seed}`;
    seed.title = "Bu seed'i Üretim ayarlarına yaz (aynı seed + farklı ayar = farkı duyarsın)";
    seed.onclick = () => { $("create-advanced").open = true; $("seed").value = String(job.seed); $("seed").focus(); $("seed").scrollIntoView({ block: "center", behavior: "smooth" }); updateCreate(); };
    meta.append(" · ", seed);
  }
  node.querySelector(".rename").onclick = async () => {
    const title = prompt("Şarkı adı", job.title);
    if (!title || !title.trim() || title.trim() === job.title) return;
    try {
      const updated = await api(`/jobs/${job.id}`, { method: "PATCH", body: JSON.stringify({ title: title.trim() }) });
      jobs = jobs.map((j) => (j.id === job.id ? updated : j));
      render();
    } catch (error) { report(error); }
  };
  buildJobMenu(node, job, active);
}

function fillStems(node, job) {
  const state = job.stems_status;
  const working = state === "queued" || state === "running";
  node.querySelector(".stems-state").classList.toggle("hidden", !working);
  node.querySelector(".stems-progress").classList.toggle("hidden", !working);
  let status = working ? "Altyapı ve vokal ayrılıyor" : "";
  if (state === "queued" && gpu && gpu.gpu.state !== "running") status = "Altyapı ve vokal için sırada · GPU açılıyor";
  node.querySelector(".stems-status").textContent = status;

  // New covers are split automatically; the button is only a retry (or for covers made before that).
  const button = node.querySelector(".stems-btn");
  const canRequest = job.status === "succeeded" && (!state || state === "failed");
  button.classList.toggle("hidden", !canRequest);
  Icons.set(button, "mic-vocal", state === "failed" ? "Tekrar dene" : "Altyapı ve vokal ayır");
  button.onclick = async () => {
    button.disabled = true;
    try {
      const result = await api(`/jobs/${job.id}/stems`, { method: "POST" });
      jobs = jobs.map((j) => (j.id === job.id ? result.job : j));
      render();
      refresh();
    } catch (error) { report(error); }
    button.disabled = false;
  };
  const error = node.querySelector(".stems-error");
  error.classList.toggle("hidden", state !== "failed");
  error.textContent = state === "failed" ? `Vokal ayırma başarısız: ${job.stems_error || "bilinmeyen hata"}` : "";
}

// Söz netliği (worker/lyric_check.py): how close Whisper's hearing of the separated vocals is to
// the lyrics sent. Among the variants of one request, the clearest is marked.
function fillLyricCheck(node, job) {
  const line = node.querySelector(".lyric-check");
  const state = job.lyric_status;
  line.classList.toggle("hidden", !state);
  line.classList.remove("best", "error", "muted");
  line.title = "";
  if (!state) { line.textContent = ""; return; }
  if (state === "running") { line.classList.add("muted"); line.textContent = "Söz netliği ölçülüyor (Whisper)"; return; }
  if (state === "failed") { line.classList.add("error"); line.textContent = `Söz netliği ölçülemedi: ${job.lyric_error || "bilinmeyen hata"}`; return; }
  if (job.lyric_score == null) { line.classList.add("muted"); line.textContent = "Söz netliği: ölçülecek söz yok"; return; }
  const scored = jobs.filter((j) => j.group === job.group && j.lyric_score != null);
  const best = scored.length > 1 && job.lyric_score === Math.max(...scored.map((j) => j.lyric_score));
  line.classList.add(best ? "best" : "muted");
  line.textContent = `Söz netliği %${job.lyric_score}` + (best ? ` · ${scored.length} düzenlemenin en neti` : "");
  line.title = `Whisper'ın duyduğu: ${job.lyric_heard || "(hiçbir şey)"}\n\nPuan, duyulan metnin gönderilen sözlere harf harf yakınlığıdır; müziğin iyiliğini değil, sözlerin anlaşılırlığını ölçer.`;
}

// ---------------------------------------------------------------- lyrics modal

function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    ok ? resolve() : reject(new Error("kopyalanamadı"));
  });
}

let lyricsJob = null;
function openLyrics(job) {
  lyricsJob = job;
  $("lyrics-title").textContent = job.title;
  $("lyrics-text").textContent = job.lyrics || "(şarkı sözü yok)";
  $("lyrics-note").textContent = "";
  $("lyrics-modal").showModal();
}
async function copyFromModal(text, label) {
  try { await copyText(text); Icons.set($("lyrics-note"), "check", `${label} kopyalandı`); }
  catch (error) { $("lyrics-note").textContent = "Kopyalanamadı: metni seçip Ctrl/Cmd+C ile kopyala"; }
}
$("lyrics-copy").addEventListener("click", () => lyricsJob && copyFromModal(lyricsJob.lyrics || "", "Sözler"));
$("lyrics-copy-style").addEventListener("click", () => lyricsJob && copyFromModal(lyricsJob.style || "", "Stil"));
$("lyrics-close").addEventListener("click", () => $("lyrics-modal").close());
$("lyrics-modal").addEventListener("click", (event) => { if (event.target === $("lyrics-modal")) $("lyrics-modal").close(); });

// ---------------------------------------------------------------- score modal
// The melody SheetSage2 took from the source is saved as ABC text. abcjs (loaded on first use)
// draws it as sheet music, plays it with a piano sound and turns it into MIDI.

const ABCJS_SRC = "https://cdnjs.cloudflare.com/ajax/libs/abcjs/6.5.2/abcjs-basic-min.js";
let abcjsLoading = null;
function loadAbcjs() {
  if (window.ABCJS) return Promise.resolve();
  if (!abcjsLoading) {
    abcjsLoading = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = ABCJS_SRC;
      script.onload = resolve;
      script.onerror = () => { abcjsLoading = null; reject(new Error("nota kütüphanesi yüklenemedi")); };
      document.head.appendChild(script);
    });
  }
  return abcjsLoading;
}

const score = { job: null, abc: "", tune: null, synth: null, timer: null, audio: null, words: null, layout: null };

// Whether the chords sound along when a score is played here (both players); what goes to the model
// is not touched.
const chordSound = {
  on: localStorage.getItem("yue.chordSound") !== "0",
  set(on) { this.on = on; localStorage.setItem("yue.chordSound", on ? "1" : "0"); },
  options() { return { chordsOff: !this.on }; },   // for abcjs
};

// ---- lyrics under the notes
// An estimate for looking and checking only (YuE2 lays the syllables out itself, see
// lyrics-layout.js). The timeline editor (daw.js) moves syllables and corrects their letters;
// that layout is saved per arrangement.

function layLyrics() {
  let layout = score.layout;
  // Saved by the unit each syllable's note starts on: back to note numbers on this score.
  if (layout.at) {
    try { layout = { ...layout, map: Timeline.mapFromOnsets(Timeline.build(score.abc), layout.at) }; } catch (error) { /* laid out automatically */ }
  }
  score.words = LyricsLayout.layOut(score.abc, layout.lyrics ?? score.job.lyrics_sent ?? score.job.lyrics, layout);
}

function stopScore() {
  if (score.synth) score.synth.stop();
  if (score.timer) score.timer.stop();
  score.synth = null;
  score.timer = null;
  document.querySelectorAll("#score-paper .abcjs-note_playing").forEach((el) => el.classList.remove("abcjs-note_playing"));
  Icons.set($("score-play"), "play", "Melodiyi çal");
}

function drawScore() {
  stopScore();
  const { placed, total, count } = score.words;
  const withLyrics = $("score-lyrics").checked && total > 0 && count > 0 && placed > 0;
  // Redrawing empties the paper for a moment; keep its height and the scroll where the user works.
  const wrap = document.querySelector(".score-wrap");
  const paper = $("score-paper");
  const top = wrap.scrollTop;
  paper.style.minHeight = paper.offsetHeight + "px";
  // One SVG per staff line, so the PDF can break pages between lines.
  score.tune = ABCJS.renderAbc("score-paper", withLyrics ? score.words.abc : score.abc, {
    responsive: "resize", add_classes: true, oneSvgPerLine: true,
    paddingleft: 16, paddingright: 16, paddingtop: 12, paddingbottom: 12,
    // Short sixteenth notes need room for their syllables: two bars to a line.
    staffwidth: 900, wrap: { minSpacing: 1.8, maxSpacing: 2.7, preferredMeasuresPerLine: 2 },
  })[0];
  paper.style.minHeight = "";
  wrap.scrollTop = top;
  let status = score.abc !== score.jobAbc
    ? "Bestenin yeni düzeltilmiş notası (bu besteden yapılacak yeni düzenlemelerde YuE2'ye verilecek). Akor içermez."
    : {
      prepared: "Zaman çizgisinde hazırlanan nota (YuE2'ye verilen nota). Akor içermez.",
      edited: "Bestenin düzeltilmiş notası (YuE2'ye verilen nota). Akor içermez.",
      auto: `Kayıttan çıkarılıp sözlere göre otomatik hazırlanan nota (YuE2'ye verilen nota). Akor içermez.${(score.job.prepare_report || []).map((r) => " " + r.text).join("")}`,
    }[score.job.score_from] || "Besteden çıkarılan melodi (YuE2'ye verilen nota). Akor içermez.";
  if (!total) status += " Bu düzenlemede söz yok.";
  else if (withLyrics) status += ` Sözler tahmini yerleştirildi: ${placed}/${total} hece bir notaya denk geldi.`;
  const short = score.words.sections.filter((section) => section.count > section.placed);
  if (withLyrics && short.length) {
    status += ` ${short.map((section) => section.tag || "söz").join(", ")}: notaya düşmeyen hece var (zaman çizgisinde görünür).`;
  }
  $("score-status").textContent = status;
  $("score-lyrics").disabled = !total;
}
$("score-lyrics").addEventListener("change", () => { if (score.words) drawScore(); });
$("score-chords").addEventListener("change", (event) => {
  chordSound.set(event.target.checked);
  if (score.synth) { stopScore(); $("score-play").click(); }   // from the start, as chosen
});

function setScoreButtons(ready) {
  for (const id of ["score-play", "score-print", "score-midi"]) $(id).disabled = !ready;
  let chords = false;
  try { chords = ready && Timeline.build(score.abc).chords.length > 0; } catch (error) { /* no timeline: no chords to switch */ }
  $("score-chords-check").classList.toggle("hidden", !chords);
  $("score-chords").checked = chordSound.on;
  $("score-daw").classList.toggle("hidden", !ready);
}

// The editors (score and syllables) live in the timeline editor, daw.js. A corrected score is
// saved on the source song; covers made from it send it to YuE2 instead of transcribing the
// recording again (see ScoreModel in score-model.js).

const scoreSource = () => score.job && score.job.source_id && sources.find((s) => s.id === score.job.source_id);

function updateSource(updated) {
  // The API leaves score_url out once the corrected score is deleted; a merge would keep the old one.
  const merge = (s) => { const out = { ...s, ...updated }; if (!updated.score_edited) delete out.score_url; return out; };
  sources = sources.map((s) => (s.id === updated.id ? merge(s) : s));
  renderSources();
}

async function openScore(job) {
  stopScore();
  score.job = job;
  score.abc = "";
  score.tune = null;
  $("score-title").textContent = `${job.title} · Nota`;
  $("score-abc").href = job.abc_download;
  $("score-paper").replaceChildren();
  $("score-status").textContent = "Nota yükleniyor…";
  setScoreButtons(false);
  $("score-modal").showModal();
  try {
    const [response] = await Promise.all([fetch(job.abc_download), loadAbcjs()]);
    if (!response.ok) throw new Error(`nota dosyası alınamadı (${response.status})`);
    const abc = await response.text();
    if (score.job !== job) return;   // another score was opened meanwhile
    score.abc = score.jobAbc = abc;
    score.layout = LyricsLayout.normalize(job.lyrics_layout, job.lyrics_start);
    layLyrics();
    drawScore();
    setScoreButtons(true);
  } catch (error) {
    if (score.job === job) $("score-status").textContent = `Nota gösterilemedi: ${error.message}`;
  }
}

$("score-play").addEventListener("click", async () => {
  if (score.synth) { stopScore(); return; }
  const button = $("score-play");
  button.disabled = true;
  button.textContent = "Ses yükleniyor…";
  try {
    // The AudioContext is made inside the click so the browser lets it play.
    score.audio = score.audio || new (window.AudioContext || window.webkitAudioContext)();
    await score.audio.resume();
    const synth = new ABCJS.synth.CreateSynth();
    await synth.init({ visualObj: score.tune, audioContext: score.audio, options: chordSound.options() });
    await synth.prime();
    let lit = [];
    const timer = new ABCJS.TimingCallbacks(score.tune, {
      eventCallback: (event) => {
        lit.forEach((el) => el.classList.remove("abcjs-note_playing"));
        if (!event) { stopScore(); return; }
        lit = event.elements.flat();
        lit.forEach((el) => el.classList.add("abcjs-note_playing"));
      },
    });
    score.synth = synth;
    score.timer = timer;
    synth.start();
    timer.start();
    Icons.set(button, "square", "Durdur");
  } catch (error) {
    stopScore();
    $("score-status").textContent = `Çalınamadı: ${error.message || error}`;
  }
  button.disabled = false;
});

// The credit is printed at the foot of every page: a fixed element repeats on each printed page,
// and the empty table footer keeps the same room free so music never runs under it.
function scorePrintHtml() {
  const escape = (text) => text.replace(/[<&>"]/g, (ch) => ({ "<": "&lt;", "&": "&amp;", ">": "&gt;", '"': "&quot;" })[ch]);
  const title = escape(score.job.title);
  const credit = jobCredit(score.job) ? `<div class="credit">${escape(CREDIT)}</div>` : "";
  return `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>${title}</title><style>
    @page { margin: 14mm 12mm; }
    body { margin: 0; font-family: system-ui, sans-serif; color: #000; background: #fff; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    table { width: 100%; border-collapse: collapse; }
    td { padding: 0; }
    svg { display: block; width: 100%; height: auto; break-inside: avoid; page-break-inside: avoid; }
    .abcjs-container { break-inside: avoid; page-break-inside: avoid; }
    .credit { position: fixed; left: 0; right: 0; bottom: 0; text-align: center; font-size: 11px; color: #000; }
    .room { height: 10mm; }
  </style></head><body>
    <table><tbody><tr><td><h1>${title}</h1>${$("score-paper").innerHTML}</td></tr></tbody>
    <tfoot><tr><td><div class="room"></div></td></tr></tfoot></table>${credit}
  </body></html>`;
}

$("score-print").addEventListener("click", () => {
  const win = window.open("", "_blank");
  if (!win) { $("score-status").textContent = "Açılır pencere engellendi; PDF için izin ver."; return; }
  win.document.write(scorePrintHtml());
  win.document.close();
  win.focus();
  win.print();
});

$("score-midi").addEventListener("click", () => {
  const midi = ABCJS.synth.getMidiFile(score.abc, { midiOutputType: "binary" })[0];
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([midi], { type: "audio/midi" }));
  link.download = `${score.job.title.replace(/[\\/:*?"<>|]+/g, "").trim() || "nota"}.mid`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
});

const closeScore = () => $("score-modal").close();
$("score-close").addEventListener("click", closeScore);
$("score-modal").addEventListener("click", (event) => { if (event.target === $("score-modal")) closeScore(); });
$("score-modal").addEventListener("cancel", (event) => { event.preventDefault(); closeScore(); });
$("score-modal").addEventListener("close", stopScore);

// ---------------------------------------------------------------- player bar
// One player for the whole page. Covers with stems play instrumental + vocals in sync,
// and each stem can be switched off with its own toggle.

const pb = { main: new Audio(), vocals: new Audio(), id: null, stems: false, inst: true, voc: true, muted: false, seeking: false };
pb.main.preload = "auto";
pb.vocals.preload = "auto";

function applyMix() {
  const volume = Number($("pb-vol").value);
  pb.main.volume = volume;
  pb.vocals.volume = volume;
  pb.main.muted = pb.muted || (pb.stems && !pb.inst);
  pb.vocals.muted = pb.muted || !pb.voc;
  Icons.set($("pb-mute"), pb.muted || volume === 0 ? "volume-x" : "volume-2");
  for (const [cls, on] of [[".toggle.inst", pb.inst], [".toggle.voc", pb.voc]]) {
    const button = $("pb-mix").querySelector(cls);
    button.classList.toggle("on", on);
    button.setAttribute("aria-pressed", String(on));
  }
}

function startPlayback() {
  pb.main.play().catch((error) => report(error));
  if (pb.stems) { pb.vocals.currentTime = pb.main.currentTime; pb.vocals.play().catch(() => {}); }
}

function togglePlayback() {
  if (!pb.id) return;
  if (pb.main.paused) startPlayback(); else { pb.main.pause(); pb.vocals.pause(); }
}

function playJob(job) {
  if (pb.id === job.id) { togglePlayback(); return; }
  const stems = job.stems_status === "succeeded" && !!job.instrumental_url && !!job.vocals_url;
  pb.main.pause();
  pb.vocals.pause();
  pb.id = job.id;
  pb.stems = stems;
  pb.inst = true;
  pb.voc = true;
  pb.main.src = stems ? job.instrumental_url : job.mp3_url;
  if (stems) pb.vocals.src = job.vocals_url; else pb.vocals.removeAttribute("src");
  pb.main.currentTime = 0;
  $("pb-mix").classList.toggle("hidden", !stems);
  $("pb-range").value = 0;
  $("pb-cur").textContent = "0:00";
  $("pb-dur").textContent = job.duration ? fmtDuration(job.duration) : "0:00";
  $("playerbar").classList.remove("hidden");
  document.body.classList.add("has-player");
  applyMix();
  updatePlayerBar();
  startPlayback();
}

function closePlayer() {
  pb.main.pause();
  pb.vocals.pause();
  pb.main.removeAttribute("src");
  pb.vocals.removeAttribute("src");
  pb.id = null;
  $("playerbar").classList.add("hidden");
  document.body.classList.remove("has-player");
  syncPlayIcons();
}

function updatePlayerBar() {
  if (!pb.id) return;
  const job = jobs.find((j) => j.id === pb.id);
  if (!job) { closePlayer(); return; }
  const h = hue(job.title + job.style);
  $("pb-art").style.background = `linear-gradient(135deg, hsl(${h} 80% 60%), hsl(${(h + 60) % 360} 70% 45%))`;
  $("pb-title").textContent = job.title + (job.variant > 1 ? ` · v${job.variant}` : "");
  $("pb-sub").textContent = pb.stems ? "Altyapı + vokal" : "Şarkı";
}

function syncPlayIcons() {
  const playing = !!pb.id && !pb.main.paused;
  Icons.set($("pb-play"), playing ? "pause" : "play");
  document.querySelectorAll(".job").forEach((node) => {
    const button = node.querySelector(".art-play");
    const on = playing && node.dataset.id === pb.id;
    Icons.set(button, on ? "pause" : "play");
    node.classList.toggle("now-playing", !!pb.id && node.dataset.id === pb.id);
  });
}

$("pb-play").addEventListener("click", togglePlayback);
$("pb-close").addEventListener("click", closePlayer);
$("pb-vol").addEventListener("input", applyMix);
$("pb-mute").addEventListener("click", () => { pb.muted = !pb.muted; applyMix(); });
$("pb-mix").querySelector(".toggle.inst").addEventListener("click", () => { pb.inst = !pb.inst; applyMix(); });
$("pb-mix").querySelector(".toggle.voc").addEventListener("click", () => { pb.voc = !pb.voc; applyMix(); });
$("pb-range").addEventListener("pointerdown", () => { pb.seeking = true; });
$("pb-range").addEventListener("pointerup", () => { pb.seeking = false; });
$("pb-range").addEventListener("input", () => {
  const total = pb.main.duration;
  if (!Number.isFinite(total)) return;
  pb.main.currentTime = (Number($("pb-range").value) / 1000) * total;
  $("pb-cur").textContent = fmtDuration(pb.main.currentTime);
  if (pb.stems) pb.vocals.currentTime = pb.main.currentTime;
});
for (const type of ["play", "pause", "ended"]) pb.main.addEventListener(type, syncPlayIcons);
pb.main.addEventListener("ended", () => { pb.vocals.pause(); });
pb.main.addEventListener("waiting", () => { if (pb.stems) pb.vocals.pause(); });
pb.main.addEventListener("playing", () => { if (pb.stems && pb.vocals.paused) { pb.vocals.currentTime = pb.main.currentTime; pb.vocals.play().catch(() => {}); } });
pb.main.addEventListener("loadedmetadata", () => { if (Number.isFinite(pb.main.duration)) $("pb-dur").textContent = fmtDuration(pb.main.duration); });
pb.main.addEventListener("timeupdate", () => {
  const total = pb.main.duration;
  if (!pb.seeking && Number.isFinite(total) && total > 0) {
    $("pb-range").value = Math.round((pb.main.currentTime / total) * 1000);
    $("pb-cur").textContent = fmtDuration(pb.main.currentTime);
  }
  if (pb.stems && !pb.main.paused && Math.abs(pb.vocals.currentTime - pb.main.currentTime) > 0.25) {
    pb.vocals.currentTime = pb.main.currentTime;
  }
});

function reuse(job) {
  if (job.folder_id && folders.some((f) => f.id === job.folder_id)) {
    setView({ type: "folder", id: job.folder_id, tab: "sources" });
  }
  if (!currentFolder()) {
    $("create-error").textContent = "Tekrar kullanmak için düzenlemeyi önce bir şarkıya taşı";
    return;
  }
  const saved = job.source_id && sources.find((s) => s.id === job.source_id);
  const design = saved && job.design_id && designs.find((d) => d.id === job.design_id);
  if (design) selectDesign(saved, design);
  else if (saved) {
    selectSource(saved);
  } else if (job.source_url && job.upload_key) {
    // Older jobs point at a temporary upload (kept 30 days).
    source = { key: job.upload_key, name: job.source_name || "beste", url: job.source_url };
    showSource(source.name, source.url, true);
  }
  // The job's own style and lyrics win over what the source remembers.
  $("title").value = job.title;
  $("style").value = job.style_base || job.style;
  $("lyrics").value = job.lyrics;
  $("cfg-scale").value = job.cfg_scale ? String(job.cfg_scale) : "";
  $("gen-kind").value = job.instrumental ? "instrumental" : "song";
  $("model").value = job.model === "ace" ? "ace" : "yue2";
  renderModel();
  // What was sent is the compiled lyrics; a design laid out in the timeline keeps the editor's.
  if (design && editorLyrics(design)) $("lyrics").value = editorLyrics(design);
  updateCreate();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ---------------------------------------------------------------- status

function renderGpu() {
  const pill = $("gpu-pill");
  const state = gpu.gpu.state;
  const worker = gpu.worker || {};
  let cls = "", text;
  if (state === "stopped") { text = "GPU kapalı · $0/sa"; }
  else if (state === "stopping") { cls = "warm"; text = "GPU kapanıyor"; }
  else if (state === "pending") { cls = "warm"; text = "GPU açılıyor"; }
  else if (state === "running") {
    const rate = GPU_HOURLY_USD[gpu.gpu.type];
    const cost = rate ? ` · ~$${rate.toFixed(2)}/sa` : "";
    if (worker.state === "busy") { cls = "busy"; text = `Üretiyor${cost}`; }
    else if (worker.state === "ready") {
      cls = "on";
      const idle = Math.max(0, gpu.now - (worker.last_activity_at || gpu.now));
      const left = Math.max(0, gpu.idle_minutes * 60 - idle);
      text = `Hazır · ${Math.ceil(left / 60)} dk sonra kapanır${cost}`;
    } else if (worker.state === "error") { cls = "bad"; text = "Worker hatası"; }
    else { cls = "warm"; text = worker.message || "Hazırlanıyor"; }
  } else { text = state; }
  if (worker.state === "no_capacity") {
    cls = "bad";
    const waited = worker.no_capacity_since ? Math.floor(Math.max(0, gpu.now - worker.no_capacity_since) / 60) : 0;
    text = `GPU kapasitesi yok · ${waited ? `${waited} dk'dır ` : ""}dakikada bir deneniyor`;
  }
  if (worker.state === "error" && state !== "running") { cls = "bad"; text = "Sunucu hata verdi · yeni işte tekrar denenir"; }
  pill.className = `pill ${cls}`;
  $("gpu-text").textContent = text;
  pill.title = [worker.message, gpu.gpu.type].filter(Boolean).join(" · ");
  $("gpu-stop").classList.toggle("hidden", !["running", "pending"].includes(state));
}

$("gpu-stop").addEventListener("click", async () => {
  if (jobs.some((j) => j.status === "running") && !confirm("Devam eden işler iptal olabilir. GPU kapatılsın mı?")) return;
  await api("/gpu/stop", { method: "POST" });
  refresh();
});

async function refresh() {
  clearTimeout(pollTimer);
  try {
    const [status, library] = await Promise.all([api("/status"), api("/library")]);
    gpu = status;
    folders = library.folders;
    sources = library.sources;
    designs = library.designs || [];
    jobs = library.jobs;
    $("offline").classList.add("hidden");
    try { localStorage.setItem("yue.folders", JSON.stringify(folders.map(({ id, name }) => ({ id, name })))); } catch (_) {}
    renderGpu();
    render();
    openReadyImports();
  } catch (error) {
    console.warn(error);
    if (error.offline) $("offline").classList.remove("hidden");
    if (!passcode) return;
  }
  const busy = jobs.some((j) => ["queued", "running"].includes(j.status) || ["queued", "running"].includes(j.stems_status))
    || sources.some(transcribing) || sources.some(accompanying) || sources.some(youtubeSending) || (gpu && gpu.gpu.state !== "stopped");
  pollTimer = setTimeout(refresh, busy ? 4000 : 20000);
}

document.addEventListener("visibilitychange", () => { if (!document.hidden && passcode) refresh(); });

window.addEventListener("online", () => { if (passcode) refresh().then(() => Recorder.offerUnsaved()); });

// Added to the home screen the studio opens like an app, also without a connection (sw.js).
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((error) => console.warn(error));

// Once recorder.js and daw.js, loaded after this file, are there too.
document.addEventListener("DOMContentLoaded", () => { if (passcode) start(); else showLogin(); });
