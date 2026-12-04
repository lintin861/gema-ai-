
const CACHE_NAME = "aicalgema-v1";

self.addEventListener("install", event => {
    self.skipWaiting();
});

self.addEventListener("activate", event => {
    event.waitUntil(
        (async () => {
            await self.clients.claim();
        })()
    );
});