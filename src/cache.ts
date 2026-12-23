/** Cache API bucket used by Transformers.js v3. Shared by the worker and the page. */
export const MODEL_CACHE_NAME = 'transformers-cache';

export interface ModelCacheInfo {
  /** False when the Cache API is missing, for example on insecure origins. */
  available: boolean;
  files: number;
  bytes: number;
}

export async function clearModelCache(): Promise<void> {
  if (typeof caches === 'undefined') return;
  await caches.delete(MODEL_CACHE_NAME);
}

/** Counts cached model files, optionally only those belonging to one model. */
export async function inspectModelCache(modelId?: string): Promise<ModelCacheInfo> {
  if (typeof caches === 'undefined') return { available: false, files: 0, bytes: 0 };
  // Checking first avoids creating an empty bucket as a side effect of looking.
  if (!(await caches.has(MODEL_CACHE_NAME))) return { available: true, files: 0, bytes: 0 };

  const cache = await caches.open(MODEL_CACHE_NAME);
  let files = 0;
  let bytes = 0;
  for (const request of await cache.keys()) {
    if (modelId && !request.url.includes(`/${modelId}/`)) continue;
    const response = await cache.match(request);
    files += 1;
    // Compressed files are stored without a length. They are small, so reading them is cheap.
    const length = response?.headers.get('content-length');
    bytes += length ? Number(length) : ((await response?.blob())?.size ?? 0);
  }
  return { available: true, files, bytes };
}
