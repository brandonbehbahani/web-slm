/**
 * The parts of the optional search by meaning that are always there: the models, and how two
 * rankings are merged. Everything else is in `hybrid.ts`, which is only loaded when it is used.
 */

export interface EmbeddingModelInfo {
  id: string;
  /** Size of `onnx/model_quantized.onnx` on the Hugging Face Hub. */
  bytes: number;
  /** Just above what questions that no entry answers have reached, see the run log in `TODO.md`. */
  minSimilarity: number;
}

export const EMBEDDING_MODELS: readonly EmbeddingModelInfo[] = [
  { id: 'TaylorAI/bge-micro-v2', bytes: 17_409_774, minSimilarity: 0.7 },
  { id: 'Xenova/all-MiniLM-L6-v2', bytes: 22_972_370, minSimilarity: 0.5 },
];
export const DEFAULT_EMBEDDING_MODEL_ID = 'TaylorAI/bge-micro-v2';

/** The usual constant for this method. It keeps a single first place from deciding everything. */
const RRF_K = 60;
/** Reciprocal Rank Fusion. Ties keep the order of the first ranking. */
export function reciprocalRankFusion(
  rankings: readonly (readonly string[])[],
  k = RRF_K,
): { id: string; score: number }[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    for (const [position, id] of ranking.entries()) {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + position + 1));
    }
  }
  return [...scores].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
}
