import { isLowMemory, planLoadTargets, type DeviceCapabilities, type LoadTarget } from './device';
import type { SLMDtype } from './types';

/** From small to large. `desktop-gpu` is too slow to be useful without WebGPU. */
export type ModelTier = 'compact' | 'balanced' | 'quality' | 'desktop-gpu';

export interface ModelInfo {
  id: string;
  label: string;
  tier: ModelTier;
  /** Of the original weights, as an SPDX identifier. */
  license: string;
  /** Devices that report less memory do not load the model unless the visitor insists. */
  minRamGb: number;
  recommendedFor: string;
  /** Weights used on WASM. WebGPU uses `q4f16`, or `q4` without shader-f16. */
  wasmDtype: SLMDtype;
  /** Size of the ONNX weights on the Hugging Face Hub, in bytes. */
  bytes: Record<SLMDtype, number>;
}

/** Models known to work with the worker. Any ONNX instruct model id can be used. */
export const SUPPORTED_MODELS: readonly ModelInfo[] = [
  {
    id: 'HuggingFaceTB/SmolLM2-135M-Instruct',
    label: 'SmolLM2 135M Instruct',
    tier: 'compact',
    license: 'Apache-2.0',
    minRamGb: 2,
    recommendedFor: 'Phones, tablets and devices with little memory',
    wasmDtype: 'int8',
    bytes: { q4f16: 117_691_126, q4: 182_068_553, int8: 137_147_867, q8: 137_147_981 },
  },
  {
    id: 'HuggingFaceTB/SmolLM2-360M-Instruct',
    label: 'SmolLM2 360M Instruct',
    tier: 'balanced',
    license: 'Apache-2.0',
    minRamGb: 4,
    recommendedFor: 'Computers, with or without WebGPU',
    wasmDtype: 'int8',
    bytes: { q4f16: 272_737_275, q4: 387_943_246, int8: 364_564_558, q8: 364_564_671 },
  },
  {
    id: 'onnx-community/Qwen2.5-0.5B-Instruct',
    label: 'Qwen2.5 0.5B Instruct',
    tier: 'quality',
    license: 'Apache-2.0',
    minRamGb: 4,
    recommendedFor: 'Computers with WebGPU',
    wasmDtype: 'int8',
    bytes: { q4f16: 483_003_582, q4: 786_156_820, int8: 512_096_557, q8: 512_096_557 },
  },
  {
    id: 'onnx-community/Qwen3-0.6B-ONNX',
    label: 'Qwen3 0.6B',
    tier: 'desktop-gpu',
    license: 'Apache-2.0',
    minRamGb: 8,
    recommendedFor: 'Computers with WebGPU, shader-f16 and at least 8 GB of memory',
    wasmDtype: 'int8',
    bytes: { q4f16: 569_789_750, q4: 919_096_585, int8: 617_687_478, q8: 617_687_575 },
  },
];

export const DEFAULT_MODEL_ID = 'HuggingFaceTB/SmolLM2-360M-Instruct';

/** Undefined for models that are not in the list. */
export function getModelInfo(modelId: string): ModelInfo | undefined {
  return SUPPORTED_MODELS.find((candidate) => candidate.id === modelId);
}

/** Null for models that are not in the list. */
export function getDownloadBytes(modelId: string, dtype: SLMDtype): number | null {
  return getModelInfo(modelId)?.bytes[dtype] ?? null;
}

/** Other models get `q4`, the one format that every ONNX export for the web is likely to have. */
export function getWasmDtype(modelId: string): SLMDtype {
  return getModelInfo(modelId)?.wasmDtype ?? 'q4';
}

/** How the URL of the weights ends. */
export function weightFileSuffix(dtype: SLMDtype): string {
  return `/model_${dtype === 'q8' ? 'quantized' : dtype}.onnx`;
}

// ---------------------------------------------------------------------------
// Recommendation
// ---------------------------------------------------------------------------

type DeviceClass = Pick<DeviceCapabilities, 'mobile' | 'memoryGb'>;

export interface ModelRecommendation {
  model: ModelInfo;
  /** What the worker will try first, or null when the device cannot run a model at all. */
  target: LoadTarget | null;
  /**
   * The device should stay on instant answers. `model` is then what to load if the visitor
   * insists, which `preload({ ignoreLimits: true })` allows.
   */
  instantOnly: boolean;
}

function modelOfTier(tier: ModelTier): ModelInfo {
  const model = SUPPORTED_MODELS.find((candidate) => candidate.tier === tier);
  if (!model) throw new Error(`No model for the tier "${tier}".`);
  return model;
}

/** Browsers report at most 8 GB on many devices, and phones end tabs long before they run out. */
const AMPLE_MEMORY_GB = 8;

function isConstrained({ mobile, memoryGb }: DeviceClass): boolean {
  return mobile ? (memoryGb ?? 0) < AMPLE_MEMORY_GB : memoryGb !== null && memoryGb < 4;
}

/**
 * The model used when the page does not name one. Only ever smaller than `DEFAULT_MODEL_ID`: a
 * larger download is for the page or the visitor to choose.
 */
export function getDefaultModelId(device: DeviceClass): string {
  return isConstrained(device) ? modelOfTier('compact').id : DEFAULT_MODEL_ID;
}

/** Picks the model that suits the device. A suggestion: nothing is loaded or changed. */
export function recommendModel(
  capabilities: Pick<DeviceCapabilities, 'webgpu' | 'shaderF16' | 'wasm' | 'mobile' | 'memoryGb'>,
): ModelRecommendation {
  const { webgpu, shaderF16, mobile, memoryGb } = capabilities;
  const hasAmpleMemory = memoryGb !== null && memoryGb >= AMPLE_MEMORY_GB;
  const tier: ModelTier = isConstrained(capabilities)
    ? 'compact'
    : // Safari and Firefox do not report memory, so they get no more than the middle.
      webgpu && shaderF16 && !mobile && hasAmpleMemory
      ? 'desktop-gpu'
      : 'balanced';
  const model = modelOfTier(tier);
  return {
    model,
    target: planLoadTargets(capabilities, model.wasmDtype)[0] ?? null,
    instantOnly: isLowMemory(capabilities),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  if (bytes < 1_000_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

/** For example "273–388 MB": the download depends on the GPU, see `planLoadTargets`. */
export function describeDownloadSize(modelId: string): string | null {
  const model = getModelInfo(modelId);
  if (!model) return null;
  const { q4f16, q4 } = model.bytes;
  const sizes = [q4f16, q4, model.bytes[model.wasmDtype]];
  return `${Math.round(Math.min(...sizes) / 1_000_000)}–${formatBytes(Math.max(...sizes))}`;
}
