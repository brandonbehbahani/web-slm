import type { SLMDtype } from './types';

export interface DeviceCapabilities {
  webgpu: boolean;
  /** Half-precision shaders, required by the q4f16 weights. */
  shaderF16: boolean;
  wasm: boolean;
}

export interface LoadTarget {
  device: 'webgpu' | 'wasm';
  dtype: SLMDtype;
}

interface GPULike {
  requestAdapter(): Promise<{ features: { has(name: string): boolean } } | null>;
}

/** Works on the main thread and in workers. Never throws. */
export async function detectCapabilities(): Promise<DeviceCapabilities> {
  const wasm = typeof WebAssembly === 'object';
  try {
    if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
      const adapter = await (navigator.gpu as unknown as GPULike).requestAdapter();
      if (adapter) return { webgpu: true, shaderF16: adapter.features.has('shader-f16'), wasm };
    }
  } catch {
    // Treat a failing adapter request as "no WebGPU".
  }
  return { webgpu: false, shaderF16: false, wasm };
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
