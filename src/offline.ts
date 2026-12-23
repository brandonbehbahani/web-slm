/** `ready`: the page and the runtime files are stored, so the next visit works without a network. */
export type OfflineStatus = 'unsupported' | 'installing' | 'ready' | 'failed';

/**
 * Registers the Service Worker that `npm run build` puts next to the page. Its scope is the
 * directory it is in, so a site served from a subdirectory only controls that. Never throws.
 */
export async function registerOffline(
  onStatus: (status: OfflineStatus) => void = () => {},
  scriptUrl = './sw.js',
): Promise<OfflineStatus> {
  const report = (status: OfflineStatus): OfflineStatus => {
    onStatus(status);
    return status;
  };
  // Also missing on insecure origins, where the browser hides it.
  const container = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker;
  if (!container || !/^https?:$/.test(location.protocol)) return report('unsupported');
  try {
    const url = new URL(scriptUrl, document.baseURI);
    report('installing');
    const registration = await container.register(url, { scope: new URL('./', url).pathname });
    if (registration.active) return report('ready');
    const worker = registration.installing ?? registration.waiting;
    if (!worker) return report('failed');
    return await new Promise((resolve) => {
      const check = (): void => {
        if (worker.state === 'activated') resolve(report('ready'));
        // The files could not be stored, for example because the connection broke.
        else if (worker.state === 'redundant') resolve(report('failed'));
      };
      worker.addEventListener('statechange', check);
      check();
    });
  } catch {
    return report('failed');
  }
}
