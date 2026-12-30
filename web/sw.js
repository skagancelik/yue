"use strict";
// Opens the studio without a connection, so a song idea can always be recorded. The network comes
// first: a deploy is seen at the next opening. The copy kept here answers only when the network does
// not. The API, S3 and everything that is not a GET go straight to the network.

const CACHE = "studio-1";
const FONTS = "fonts-1";
const FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com"];
const PATIENCE = 4000;   // ms a page waits for a bad connection before it opens from the copy
let slow = false;        // the last request ran out of patience: its page's other files do not wait again
// Everything index.html loads (tests/web.test.js compares the two).
const SHELL = ["/", "/style.css", "/manifest.json", "/serkanify-icon.png", "/serkanify-logo.svg", "/app-icon-180.png",
  "/icons.js", "/score-model.js", "/midi.js", "/lyrics-layout.js", "/timeline.js", "/align.js", "/placing.js", "/arrange.js",
  "/app.js", "/recorder.js", "/daw.js", "/pad.js"];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE && name !== FONTS) await caches.delete(name);
    await self.clients.claim();
  })());
});

async function networkFirst(event, path) {
  const cache = await caches.open(CACHE);
  const network = fetch(event.request).then((response) => {
    slow = false;
    // Kept by path: the address Google sends back to carries a one-time code.
    if (response.ok) event.waitUntil(cache.put(path, response.clone()));
    return response;
  });
  let timer;
  const patience = new Promise((resolve) => { timer = setTimeout(() => { slow = true; resolve(); }, slow ? 300 : PATIENCE); });
  const response = await Promise.race([network, patience]).catch(() => null);
  clearTimeout(timer);
  return response || (await cache.match(path)) || network;
}

async function cacheFirst(event) {
  const cache = await caches.open(FONTS);
  const kept = await cache.match(event.request);
  if (kept) return kept;
  const response = await fetch(event.request);
  if (response.ok || response.type === "opaque") event.waitUntil(cache.put(event.request, response.clone()));
  return response;
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  if (FONT_HOSTS.includes(url.hostname)) event.respondWith(cacheFirst(event));
  else if (url.origin === self.location.origin && !url.pathname.startsWith("/api/")) {
    event.respondWith(networkFirst(event, url.pathname === "/index.html" ? "/" : url.pathname));
  }
});
