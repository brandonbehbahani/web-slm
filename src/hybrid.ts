import {
  DEFAULT_EMBEDDING_MODEL_ID,
  EMBEDDING_MODELS,
  reciprocalRankFusion,
} from './embeddings';
import type { SearchResult } from './fallback';
import { pinEntry, type PackIndex } from './retrieval';
import type { Embedder, EmbeddingsConfig, KnowledgeEntry, WorkerLike } from './types';

/**
 * Optional search by meaning next to the search by words. Both rankings are merged by rank and
 * not by score, because BM25 scores and cosine similarities have nothing in common.
 *
 * A chunk of its own, so that pages without embeddings do not download it. Free of
 * Transformers.js imports: the local model runs in a worker.
 */

const DEFAULT_MIN_SIMILARITY = 0.5;
/** Entries that follow the most similar one more distantly than this are only its neighbours. */
const MAX_DISTANCE_TO_BEST = 0.08;

/** 0 for vectors without a length, or of different lengths. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let lengthA = 0;
  let lengthB = 0;
  for (const [at, x] of a.entries()) {
    const y = b[at] ?? 0;
    dot += x * y;
    lengthA += x * x;
    lengthB += y * y;
  }
  return lengthA > 0 && lengthB > 0 ? dot / Math.sqrt(lengthA * lengthB) : 0;
}

/**
 * Short passages, compared one by one, because a single vector for the whole entry blurs its
 * topics. The run log in TODO.md has the comparison.
 */
function splitEntry({ title, summary, aliases = [] }: KnowledgeEntry): string[] {
  return [title, ...aliases, ...summary.split(/(?<=\.)\s+/)];
}

export interface HybridSearch {
  /** Starts loading and indexing, so that the first question does not have to wait for it. */
  warmUp(): void;
  /**
   * Improves a search by words. Gives up after a short wait, for example while the model is
   * loading, and on any error: the search by words is then the result. Never rejects.
   */
  refine(search: SearchResult): Promise<SearchResult>;
  destroy(): void;
}

/** How long a question may wait for the embedding model. */
const MAX_WAIT_MS = 150;

export function createHybridSearch(
  index: PackIndex,
  embedder: Embedder & { destroy?(): void },
  minSimilarity = DEFAULT_MIN_SIMILARITY,
): HybridSearch {
  let vectors: Promise<number[][]> | null = null;
  const passages = index.entries.flatMap(({ entry }) =>
    splitEntry(entry).map((text) => ({ id: entry.id, text })),
  );

  function getVectors(): Promise<number[][]> {
    vectors ??= embedder.embed(passages.map(({ text }) => text)).then((result) => {
      if (result.length !== passages.length) throw new Error('The embedder returned too few vectors.');
      return result;
    });
    // The next question tries again.
    vectors.catch(() => (vectors = null));
    return vectors;
  }

  async function findSimilar(question: string): Promise<string[]> {
    const known = await getVectors();
    const [target = []] = await embedder.embed([question]);
    const best = new Map<string, number>();
    for (const [at, { id }] of passages.entries()) {
      const similarity = cosineSimilarity(target, known[at] ?? []);
      if (similarity > (best.get(id) ?? -1)) best.set(id, similarity);
    }
    const similar = [...best].sort((a, b) => b[1] - a[1]);
    const least = Math.max(minSimilarity, (similar[0]?.[1] ?? 0) - MAX_DISTANCE_TO_BEST);
    return similar.filter(([, similarity]) => similarity >= least).map(([id]) => id);
  }

  return {
    warmUp: () => void getVectors().catch(() => {}),
    async refine(search) {
      const { analysis, resolved, ranked } = search;
      // Greetings have nothing to search for. A name or topic that the pack rules out, such as
      // an unknown employer, must not come back because something similar exists.
      if (analysis.terms.length === 0 || analysis.isRuledOut) return search;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const similar = await Promise.race([
          findSimilar(resolved.question),
          new Promise<null>((resolve) => {
            timer = setTimeout(resolve, MAX_WAIT_MS, null);
          }),
        ]);
        if (!similar?.length) return search;
        const fused = reciprocalRankFusion([ranked.map(({ entry }) => entry.id), similar]);
        const merged = fused.flatMap(({ id, score }) => {
          const entry = index.byId.get(id)?.entry;
          return entry ? [{ entry, score }] : [];
        });
        return {
          ...search,
          ranked: pinEntry(index, merged, resolved.entryId),
          isGuess: ranked.length === 0,
        };
      } catch (error) {
        console.warn('[web-slm] Searching by meaning failed, so only words were used.', error);
        return search;
      } finally {
        clearTimeout(timer);
      }
    },
    destroy: () => embedder.destroy?.(),
  };
}

// ---------------------------------------------------------------------------
// Local model
// ---------------------------------------------------------------------------

/**
 * Runs the embedding model in a worker of its own. It is needed before the language model is
 * loaded, and also where Chrome's built-in model makes that one unnecessary.
 */
export function createWorkerEmbedder(
  createWorker: () => WorkerLike,
  modelId: string,
): Embedder & { destroy(): void } {
  const waiting = new Map<string, { resolve(vectors: number[][]): void; reject(error: Error): void }>();
  let worker: WorkerLike | null = null;
  let nextId = 0;

  function stop(reason: string): void {
    worker?.terminate();
    worker = null;
    for (const { reject } of waiting.values()) reject(new Error(reason));
    waiting.clear();
  }

  function start(): WorkerLike {
    const created = createWorker();
    created.addEventListener('message', ({ data }) => {
      if (data.type !== 'embeddings' && data.type !== 'embed-error') return;
      const request = waiting.get(data.id);
      waiting.delete(data.id);
      if (data.type === 'embeddings') request?.resolve(data.vectors);
      else request?.reject(new Error(data.message));
    });
    for (const type of ['error', 'messageerror'] as const) {
      created.addEventListener(type, (event) => {
        event.preventDefault();
        stop('The embedding worker failed to run.');
      });
    }
    return created;
  }

  return {
    async embed(texts) {
      worker ??= start();
      const id = `${(nextId += 1)}`;
      const vectors = new Promise<number[][]>((resolve, reject) => waiting.set(id, { resolve, reject }));
      worker.postMessage({ type: 'embed', id, modelId, texts });
      return vectors;
    },
    destroy: () => stop('The embedding worker was stopped.'),
  };
}

export function createConfiguredSearch(
  index: PackIndex,
  config: Exclude<EmbeddingsConfig, false>,
  createWorker: () => WorkerLike,
): HybridSearch {
  if (typeof config === 'object' && 'embed' in config) {
    return createHybridSearch(index, config, config.minSimilarity);
  }
  const { modelId = DEFAULT_EMBEDDING_MODEL_ID, minSimilarity } = config === true ? {} : config;
  const known = EMBEDDING_MODELS.find(({ id }) => id === modelId);
  return createHybridSearch(
    index,
    createWorkerEmbedder(createWorker, modelId),
    minSimilarity ?? known?.minSimilarity,
  );
}
