import type { SLMDtype } from './types';

export interface ModelInfo {
  id: string;
  label: string;
  /** Size of the ONNX weights on the Hugging Face Hub, in bytes. */
  bytes: Record<SLMDtype, number>;
}

/** Models known to work with the worker. Any ONNX instruct model id can be used. */
export const SUPPORTED_MODELS: readonly ModelInfo[] = [
  {
    id: 'HuggingFaceTB/SmolLM2-360M-Instruct',
    label: 'SmolLM2 360M Instruct',
    bytes: { q4f16: 272_737_275, q4: 387_943_246 },
  },
  {
    id: 'onnx-community/Qwen2.5-0.5B-Instruct',
    label: 'Qwen2.5 0.5B Instruct',
    bytes: { q4f16: 483_003_582, q4: 786_156_820 },
  },
];

export const DEFAULT_MODEL_ID = 'HuggingFaceTB/SmolLM2-360M-Instruct';

/** Null for models that are not in the list. */
export function getDownloadBytes(modelId: string, dtype: SLMDtype): number | null {
  return SUPPORTED_MODELS.find((candidate) => candidate.id === modelId)?.bytes[dtype] ?? null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  if (bytes < 1_000_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

/** For example "273–388 MB": the WebGPU (q4f16) and WASM (q4) downloads differ. */
export function describeDownloadSize(modelId: string): string | null {
  const model = SUPPORTED_MODELS.find((candidate) => candidate.id === modelId);
  if (!model) return null;
  const small = Math.round(model.bytes.q4f16 / 1_000_000);
  return `${small}–${formatBytes(model.bytes.q4)}`;
}
