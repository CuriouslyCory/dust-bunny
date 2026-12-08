export function installServiceWorker(opts: { debug: boolean }): void {
  if (!('serviceWorker' in navigator)) return;
  const container = navigator.serviceWorker;
  if (import.meta.env.DEV || opts.debug) {
    void container
      .getRegistrations()
      .then((regs) => Promise.all(regs.map((r) => r.unregister())))
      .then(() => {
        if (container.controller) location.reload();
      });
    return;
  }
  container
    .register('/sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void reg.update().catch(() => {});
      });
    })
    .catch((err) => console.warn('[pwa] service worker registration failed', err));
}
