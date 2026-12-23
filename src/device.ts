import type { BuiltInAIStatus, LoadBlock, SLMDtype } from './types';

export interface DeviceCapabilities {
  /** A hardware GPU. Software renderers do not count: they are slower than WASM. */
  webgpu: boolean;
  /** WebGPU exists, but only on a CPU renderer such as SwiftShader. */
  softwareGpuDetected: boolean;
  /** Half-precision shaders, required by the q4f16 weights. */
  shaderF16: boolean;
  wasm: boolean;
  /** The page has COOP and COEP headers, which `SharedArrayBuffer` needs. */
  crossOriginIsolated: boolean;
  /** Threads the WASM runtime will use. */
  wasmThreads: number;
  /** Always `unavailable` in workers, which do not see this API. */
  builtInAI: BuiltInAIStatus;
  /** A phone or tablet. Workers cannot recognise an iPad that presents itself as a Mac. */
  mobile: boolean;
  /** Rounded and capped by the browser. Null in Safari and Firefox, which do not report it. */
  memoryGb: number | null;
}

export interface LoadTarget {
  device: 'webgpu' | 'wasm';
  dtype: SLMDtype;
}

interface AdapterInfoLike {
  vendor?: string;
  architecture?: string;
  device?: string;
  description?: string;
  isFallbackAdapter?: boolean;
}

interface AdapterLike {
  features: { has(name: string): boolean };
  info?: AdapterInfoLike;
  /** Replaced by `info.isFallbackAdapter` in newer browsers. */
  isFallbackAdapter?: boolean;
  /** Replaced by `info` in newer browsers. */
  requestAdapterInfo?(): Promise<AdapterInfoLike>;
}

interface GPULike {
  requestAdapter(): Promise<AdapterLike | null>;
}

const SOFTWARE_RENDERER =
  /swiftshader|llvmpipe|lavapipe|softpipe|swrast|basic render|\bwarp\b|software (?:adapter|rasterizer|renderer)/i;

async function isSoftwareAdapter(adapter: AdapterLike): Promise<boolean> {
  if (adapter.isFallbackAdapter) return true;
  try {
    const info = adapter.info ?? (await adapter.requestAdapterInfo?.());
    if (!info) return false;
    if (info.isFallbackAdapter) return true;
    const { vendor, architecture, device, description } = info;
    return SOFTWARE_RENDERER.test([vendor, architecture, device, description].join(' '));
  } catch {
    // Browsers may withhold the details. The adapter itself still works.
    return false;
  }
}

const MAX_WASM_THREADS = 4;

const isIsolated = (): boolean => globalThis.crossOriginIsolated === true;

/** More than one thread needs shared memory. Asking for it without isolation would throw. */
export function getWasmThreads(): number {
  if (!isIsolated() || typeof SharedArrayBuffer === 'undefined') return 1;
  return Math.min(MAX_WASM_THREADS, navigator.hardwareConcurrency || 2);
}

/** Works on the main thread and in workers. Never throws. */
export async function detectCapabilities(): Promise<DeviceCapabilities> {
  const [gpu, builtInAI] = await Promise.all([detectGpu(), detectBuiltInAI()]);
  return {
    ...gpu,
    wasm: typeof WebAssembly === 'object',
    crossOriginIsolated: isIsolated(),
    wasmThreads: getWasmThreads(),
    builtInAI,
    ...getDeviceClass(),
  };
}

async function detectGpu(): Promise<
  Pick<DeviceCapabilities, 'webgpu' | 'softwareGpuDetected' | 'shaderF16'>
> {
  let softwareGpuDetected = false;
  try {
    if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
      const adapter = await (navigator.gpu as unknown as GPULike).requestAdapter();
      if (adapter) {
        softwareGpuDetected = await isSoftwareAdapter(adapter);
        if (!softwareGpuDetected) {
          const shaderF16 = adapter.features.has('shader-f16');
          return { webgpu: true, softwareGpuDetected, shaderF16 };
        }
      }
    }
  } catch {
    // Treat a failing adapter request as "no WebGPU".
  }
  return { webgpu: false, softwareGpuDetected, shaderF16: false };
}

/**
 * Targets to try in order. GPUs without shader-f16 cannot run q4f16, so they get q4. The best
 * weights for WASM depend on the model, see `getWasmDtype`.
 */
export function planLoadTargets(
  capabilities: Pick<DeviceCapabilities, 'webgpu' | 'shaderF16' | 'wasm'>,
  wasmDtype: SLMDtype,
): LoadTarget[] {
  const targets: LoadTarget[] = [];
  if (capabilities.webgpu) {
    targets.push({ device: 'webgpu', dtype: capabilities.shaderF16 ? 'q4f16' : 'q4' });
  }
  if (capabilities.wasm) targets.push({ device: 'wasm', dtype: wasmDtype });
  return targets;
}

// ---------------------------------------------------------------------------
// Chrome's built-in model
// ---------------------------------------------------------------------------

export interface LanguageModelSession {
  prompt(input: string, options?: { signal?: AbortSignal }): Promise<string>;
  promptStreaming?(input: string, options?: { signal?: AbortSignal }): ReadableStream<string>;
  /** Tokens in the session so far. Named `inputUsage` before Chrome 148. */
  contextUsage?: number;
  inputUsage?: number;
  measureContextUsage?(input: string): Promise<number>;
  measureInputUsage?(input: string): Promise<number>;
  destroy(): void;
}

export interface LanguageModelCreateOptions {
  initialPrompts?: { role: 'system' | 'user' | 'assistant'; content: string }[];
  signal?: AbortSignal;
  monitor?: (monitor: EventTarget) => void;
}

export interface LanguageModelApi {
  availability(options?: object): Promise<string>;
  create(options?: LanguageModelCreateOptions): Promise<LanguageModelSession>;
}

/** Has to be the same for `availability()` and `create()`, or the first says nothing about the second. */
export const BUILT_IN_AI_LANGUAGES = {
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }],
};

/** `ai.languageModel` is the name from before the API was standardised. */
export function getLanguageModel(): { api: LanguageModelApi; legacy: boolean } | null {
  const scope = globalThis as {
    LanguageModel?: LanguageModelApi;
    ai?: { languageModel?: LanguageModelApi };
  };
  if (typeof scope.LanguageModel?.availability === 'function') {
    return { api: scope.LanguageModel, legacy: false };
  }
  const old = scope.ai?.languageModel;
  return typeof old?.availability === 'function' ? { api: old, legacy: true } : null;
}

/** The first call can wait for a browser component that never answers. */
const AVAILABILITY_TIMEOUT_MS = 3_000;

/** Only looks: `availability()` never starts a download. Never throws. */
export async function detectBuiltInAI(): Promise<BuiltInAIStatus> {
  const model = getLanguageModel();
  if (!model) return 'unavailable';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const status = await Promise.race([
      model.api.availability(BUILT_IN_AI_LANGUAGES),
      new Promise<string>((resolve) => {
        timer = setTimeout(resolve, AVAILABILITY_TIMEOUT_MS, 'unavailable');
      }),
    ]);
    return status === 'available' || status === 'downloadable' || status === 'downloading'
      ? status
      : 'unavailable';
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

const LOW_MEMORY_GB = 2;

interface NavigatorHints {
  userAgent?: string;
  maxTouchPoints?: number;
  userAgentData?: { mobile?: boolean };
  /** Rounded and capped by the browser. Missing in Safari and Firefox. */
  deviceMemory?: number;
}

function isMobile({ userAgent = '', maxTouchPoints = 0, userAgentData }: NavigatorHints): boolean {
  if (userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)) return true;
  // iPadOS presents itself as a Mac, but no Mac has a touch screen.
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1;
}

/** What the browser reveals right away, without asking for an adapter. */
export function getDeviceClass(): Pick<DeviceCapabilities, 'mobile' | 'memoryGb'> {
  if (typeof navigator === 'undefined') return { mobile: false, memoryGb: null };
  const hints = navigator as NavigatorHints;
  return { mobile: isMobile(hints), memoryGb: hints.deviceMemory ?? null };
}

/** Too little for any model, or a phone that does not say. */
export function isLowMemory({
  mobile,
  memoryGb,
}: Pick<DeviceCapabilities, 'mobile' | 'memoryGb'>): boolean {
  return memoryGb === null ? mobile : memoryGb <= LOW_MEMORY_GB;
}

/**
 * Phones end a tab that uses too much memory, without an error to catch, so the check has to
 * come first. Runs on the page, because workers do not see `maxTouchPoints`. `minRamGb` is what
 * the model needs; 2 GB is never enough, not even for the smallest one.
 */
export function checkMemory(minRamGb = 0): LoadBlock | null {
  const device = getDeviceClass();
  const { memoryGb } = device;
  if (!isLowMemory(device) && (memoryGb === null || memoryGb >= minRamGb)) return null;
  return {
    reason: 'low-memory',
    message:
      memoryGb === null
        ? 'This looks like a phone or tablet, which may not have enough memory for the local model.'
        : `The local model needs more memory than this device has (about ${memoryGb} GB).`,
  };
}
