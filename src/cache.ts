import { formatBytes, getDownloadBytes } from './models';
import type { LoadBlock, SLMDtype } from './types';

/** Cache API bucket used by Transformers.js, which the worker sets as its `env.cacheKey`. */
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

/** Space for the other model files, and because browsers only estimate what is free. */
const STORAGE_HEADROOM = 1.1;

/** Bytes this site may still store, or null when the browser does not say. */
export async function estimateFreeStorage(): Promise<number | null> {
  try {
    const { quota, usage = 0 } = await navigator.storage.estimate();
    return quota === undefined ? null : Math.max(0, quota - usage);
  } catch {
    // Missing on insecure origins and in older browsers.
    return null;
  }
}

async function areWeightsCached(modelId: string, dtype: SLMDtype): Promise<boolean> {
  if (!(await caches.has(MODEL_CACHE_NAME))) return false;
  const cache = await caches.open(MODEL_CACHE_NAME);
  const requests = await cache.keys();
  return requests.some(({ url }) => url.includes(`/${modelId}/`) && url.endsWith(`_${dtype}.onnx`));
}

/**
 * Tells whether the weights fit before hundreds of megabytes are downloaded. Null when they do,
 * are cached already, or when their size or the free space is unknown.
 */
export async function checkStorage(modelId: string, dtype: SLMDtype): Promise<LoadBlock | null> {
  const downloadBytes = getDownloadBytes(modelId, dtype);
  // Without the Cache API nothing is stored, so there is nothing to run out of.
  if (downloadBytes === null || typeof caches === 'undefined') return null;
  const availableBytes = await estimateFreeStorage();
  const requiredBytes = Math.ceil(downloadBytes * STORAGE_HEADROOM);
  if (availableBytes === null || availableBytes >= requiredBytes) return null;
  if (await areWeightsCached(modelId, dtype).catch(() => false)) return null;
  return {
    reason: 'insufficient-storage',
    message: `The local model needs ${formatBytes(requiredBytes)} of free browser storage, but only ${formatBytes(availableBytes)} is available.`,
    requiredBytes,
    availableBytes,
  };
}
