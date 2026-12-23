import { formatBytes, getDownloadBytes, weightFileSuffix } from './models';
import {
  clearStoredFiles,
  getStoredBytes,
  inspectStoredFiles,
  isOpfsAvailable,
  isStoragePersisted,
  isWeightFile,
  modelIdOf,
  readStoredFile,
} from './storage';
import type { LoadBlock, SLMDtype } from './types';

/**
 * Cache API bucket for the small model files, and for the weights where OPFS is unavailable. The
 * default name of Transformers.js, so weights from earlier versions are still found.
 */
export const MODEL_CACHE_NAME = 'transformers-cache';

export type StorageBackend = 'opfs' | 'cache-api' | 'none';

export interface ModelCacheInfo {
  /** False when nothing can be stored, for example on insecure origins. */
  available: boolean;
  /** Where the weights are or, without any, where they would go. */
  backend: StorageBackend;
  /** Whether the browser promised not to evict the files. Null when it does not say. */
  persisted: boolean | null;
  /** Complete files. */
  files: number;
  bytes: number;
  /** Bytes of interrupted downloads, which the next attempt does not have to fetch. */
  partialBytes: number;
  /** Models with at least one file, complete or not. */
  modelIds: string[];
}

/** Null when there is no Cache API or the browser refuses to use it. */
async function openCache(): Promise<Cache | null> {
  try {
    return await caches.open(MODEL_CACHE_NAME);
  } catch {
    return null;
  }
}

/** Like `openCache`, but does not create an empty bucket as a side effect of looking. */
async function openExistingCache(): Promise<Cache | null> {
  try {
    return (await caches.has(MODEL_CACHE_NAME)) ? await openCache() : null;
  } catch {
    return null;
  }
}

/**
 * The `env.customCache` of Transformers.js, which looks here before it downloads and stores each
 * response afterwards. Weights that are in OPFS by then must not be stored a second time.
 */
export const modelCache = {
  async match(url: string): Promise<Response | undefined> {
    const stored = isWeightFile(url) ? await readStoredFile(url) : null;
    return stored ?? (await openCache())?.match(url);
  },
  async put(url: string, response: Response): Promise<void> {
    if (isWeightFile(url) && (await readStoredFile(url))) return;
    await (await openCache())?.put(url, response);
  },
};

/** Clears both places. A download that is running continues, but is not stored. */
export async function clearModelCache(): Promise<void> {
  const results = await Promise.allSettled([
    clearStoredFiles(),
    typeof caches === 'undefined' ? null : caches.delete(MODEL_CACHE_NAME),
  ]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

/** Counts stored model files, optionally only those belonging to one model. */
export async function inspectModelCache(modelId?: string): Promise<ModelCacheInfo> {
  const [hasOpfs, persisted, stored, cache] = await Promise.all([
    isOpfsAvailable(),
    isStoragePersisted(),
    inspectStoredFiles(modelId),
    openExistingCache(),
  ]);
  const modelIds = new Set(stored.modelIds);
  let { files, bytes } = stored;
  let hasCachedWeights = false;
  for (const request of (await cache?.keys()) ?? []) {
    if (modelId && !request.url.includes(`/${modelId}/`)) continue;
    const response = await cache?.match(request);
    files += 1;
    // Compressed files are stored without a length. They are small, so reading them is cheap.
    const length = response?.headers.get('content-length');
    bytes += length ? Number(length) : ((await response?.blob())?.size ?? 0);
    const owner = modelIdOf(request.url);
    if (owner) modelIds.add(owner);
    hasCachedWeights ||= isWeightFile(request.url);
  }
  const hasCacheApi = typeof caches !== 'undefined';
  const usesOpfs = hasOpfs && (stored.bytes + stored.partialBytes > 0 || !hasCachedWeights);
  return {
    available: hasOpfs || hasCacheApi,
    backend: usesOpfs ? 'opfs' : hasCacheApi ? 'cache-api' : 'none',
    persisted,
    files,
    bytes,
    partialBytes: stored.partialBytes,
    modelIds: [...modelIds],
  };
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

async function areWeightsCached(modelId: string, suffix: string): Promise<boolean> {
  const requests = (await (await openExistingCache())?.keys()) ?? [];
  return requests.some(({ url }) => url.includes(`/${modelId}/`) && url.endsWith(suffix));
}

/**
 * Tells whether the weights fit before hundreds of megabytes are downloaded. Null when they do,
 * are stored already, or when their size or the free space is unknown. Bytes of an interrupted
 * download already take up space, so only the rest has to fit.
 */
export async function checkStorage(modelId: string, dtype: SLMDtype): Promise<LoadBlock | null> {
  const totalBytes = getDownloadBytes(modelId, dtype);
  // Where nothing can be stored, there is nothing to run out of.
  if (totalBytes === null || (typeof caches === 'undefined' && !(await isOpfsAvailable()))) {
    return null;
  }
  const suffix = weightFileSuffix(dtype);
  const storedBytes = await getStoredBytes(modelId, suffix).catch(() => 0);
  const availableBytes = await estimateFreeStorage();
  const requiredBytes = Math.ceil(Math.max(0, totalBytes - storedBytes) * STORAGE_HEADROOM);
  if (availableBytes === null || availableBytes >= requiredBytes) return null;
  if (await areWeightsCached(modelId, suffix).catch(() => false)) return null;
  return {
    reason: 'insufficient-storage',
    message: `The local model needs ${formatBytes(requiredBytes)} of free browser storage, but only ${formatBytes(availableBytes)} is available.`,
    requiredBytes,
    availableBytes,
  };
}
