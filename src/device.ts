import type { LoadBlock, SLMDtype } from './types';

export interface DeviceCapabilities {
  /** A hardware GPU. Software renderers do not count: they are slower than WASM. */
  webgpu: boolean;
  /** WebGPU exists, but only on a CPU renderer such as SwiftShader. */
  softwareGpuDetected: boolean;
  /** Half-precision shaders, required by the q4f16 weights. */
  shaderF16: boolean;
  wasm: boolean;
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

/** Works on the main thread and in workers. Never throws. */
export async function detectCapabilities(): Promise<DeviceCapabilities> {
  const wasm = typeof WebAssembly === 'object';
  let softwareGpuDetected = false;
  try {
    if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
      const adapter = await (navigator.gpu as unknown as GPULike).requestAdapter();
      if (adapter) {
        softwareGpuDetected = await isSoftwareAdapter(adapter);
        if (!softwareGpuDetected) {
          const shaderF16 = adapter.features.has('shader-f16');
          return { webgpu: true, softwareGpuDetected, shaderF16, wasm };
        }
      }
    }
  } catch {
    // Treat a failing adapter request as "no WebGPU".
  }
  return { webgpu: false, softwareGpuDetected, shaderF16: false, wasm };
}

/**
 * Targets to try in order. GPUs without shader-f16 cannot run q4f16, so they get
 * q4, which is also the file the WASM attempt needs: a failure costs no extra download.
 */
export function planLoadTargets(capabilities: DeviceCapabilities): LoadTarget[] {
  const targets: LoadTarget[] = [];
  if (capabilities.webgpu) {
    targets.push({ device: 'webgpu', dtype: capabilities.shaderF16 ? 'q4f16' : 'q4' });
  }
  if (capabilities.wasm) targets.push({ device: 'wasm', dtype: 'q4' });
  return targets;
}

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

/**
 * Phones end a tab that uses too much memory, without an error to catch, so the check has to
 * come first. Runs on the page, because workers do not see `maxTouchPoints`.
 */
export function checkMemory(): LoadBlock | null {
  if (typeof navigator === 'undefined') return null;
  const hints = navigator as NavigatorHints;
  const { deviceMemory } = hints;
  const isLow = deviceMemory === undefined ? isMobile(hints) : deviceMemory <= LOW_MEMORY_GB;
  if (!isLow) return null;
  return {
    reason: 'low-memory',
    message:
      deviceMemory === undefined
        ? 'This looks like a phone or tablet, which may not have enough memory for the local model.'
        : `The local model needs more memory than this device has (${deviceMemory} GB or less).`,
  };
}
