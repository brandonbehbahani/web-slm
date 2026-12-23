import type { GenerationMetrics } from './types';

/** Counts model tokens. Text chunks are no substitute: one chunk can cover several tokens. */
export function createTokenMeter(now: () => number = () => performance.now()) {
  const startedAt = now();
  let promptTokens = 0;
  let cachedPrefixTokens: number | undefined;
  let outputTokens = 0;
  let firstAt: number | null = null;
  let lastAt = startedAt;

  return {
    addPrompt(count: number): void {
      promptTokens += count;
    },
    setCachedPrefix(count: number): void {
      cachedPrefixTokens = count;
    },
    /** Replaces counts that were estimated while the answer was being written. */
    correct(counts: { promptTokens?: number; outputTokens?: number }): void {
      promptTokens = counts.promptTokens ?? promptTokens;
      outputTokens = counts.outputTokens ?? outputTokens;
    },
    addOutput(count: number): void {
      if (count === 0) return;
      lastAt = now();
      firstAt ??= lastAt;
      outputTokens += count;
    },
    read(): GenerationMetrics {
      const decodeMs = firstAt === null ? 0 : lastAt - firstAt;
      return {
        promptTokens,
        outputTokens,
        ttftMs: firstAt === null ? null : firstAt - startedAt,
        // The first token belongs to the prompt phase, so it is left out of the rate.
        tokensPerSecond: decodeMs > 0 ? ((outputTokens - 1) * 1000) / decodeMs : null,
        ...(cachedPrefixTokens === undefined ? {} : { cachedPrefixTokens }),
      };
    },
  };
}
