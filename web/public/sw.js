// Minimal service worker so the browser offers "Install app". It caches nothing on purpose:
// every request goes to the network, so a new deploy is never hidden behind a stale copy and
// no draft, email or key is ever stored by the worker.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
