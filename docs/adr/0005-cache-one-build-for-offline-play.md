---
status: accepted
---

# Offline play uses one versioned build cache

An installed game must launch offline with matching HTML, JavaScript chunks, and models. The Vite build hashes the worker source, precache URLs, and file contents into the worker version. The service worker fills that version's cache at install, takes control after install succeeds, and removes old build caches on activation. It uses the HTTP cache for hashed assets and revalidates unversioned precache URLs. Runtime requests leave the build cache unchanged.

Navigations and model requests prefer the network and fall back to precached files when the network fails. This gives online launches the deployed page immediately and lets the network serve current model manifests and assets. Models fall back to the same offline build. Google Fonts use a separate network-first cache, which also accepts opaque stylesheet responses. Non-GET requests, API requests including OAuth navigations, and the worker script bypass the worker.

Development and debug sessions unregister workers and reload once if a worker still controls the page. Unregistering alone leaves the current page controlled, so the existing worker also bypasses debug navigations and requests from debug clients. Installed clients check for a new worker when they return to the foreground, since they can stay open through deployments.

The worker declares the small subset of service worker globals it uses. The project's TypeScript library targets the DOM, whose global declarations overlap with the Web Worker library.
