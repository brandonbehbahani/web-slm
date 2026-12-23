import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkStorage, estimateFreeStorage } from '../src/cache';
import { checkMemory, detectCapabilities, getWasmThreads, planLoadTargets } from '../src/device';
import {
  DEFAULT_MODEL_ID,
  describeDownloadSize,
  getDefaultModelId,
  getDownloadBytes,
  getWasmDtype,
  recommendModel,
  SUPPORTED_MODELS,
  weightFileSuffix,
} from '../src/models';

afterEach(() => vi.unstubAllGlobals());

describe('detectCapabilities', () => {
  const stubAdapter = (adapter: object | null): void => {
    const features = new Set(['shader-f16']);
    const requestAdapter = async () => (adapter ? { features, ...adapter } : null);
    vi.stubGlobal('navigator', { gpu: { requestAdapter } });
  };

  it.each([
    ['SwiftShader', { info: { vendor: 'google', architecture: 'swiftshader' } }],
    ['llvmpipe', { info: { vendor: 'mesa', description: 'llvmpipe (LLVM 19.1.0, 256 bits)' } }],
    ['Lavapipe', { info: { device: 'Lavapipe' } }],
    ['Windows', { info: { description: 'Microsoft Basic Render Driver' } }],
    ['a fallback adapter', { info: { isFallbackAdapter: true } }],
    ['an older fallback adapter', { isFallbackAdapter: true }],
    ['requestAdapterInfo', { requestAdapterInfo: async () => ({ device: 'Google SwiftShader' }) }],
  ])('treats a software GPU as no WebGPU: %s', async (_name, adapter) => {
    stubAdapter(adapter);
    const capabilities = await detectCapabilities();
    expect(capabilities).toMatchObject({ webgpu: false, softwareGpuDetected: true, shaderF16: false });
    expect(planLoadTargets(capabilities, 'int8')).toEqual([{ device: 'wasm', dtype: 'int8' }]);
  });

  it.each([
    ['a named GPU', { info: { vendor: 'apple', architecture: 'metal-3' } }],
    ['empty details', { info: { vendor: '', architecture: '', device: '', description: '' } }],
    ['no details', {}],
    ['withheld details', { requestAdapterInfo: () => Promise.reject(new Error('denied')) }],
  ])('uses the GPU with %s', async (_name, adapter) => {
    stubAdapter(adapter);
    const capabilities = await detectCapabilities();
    expect(capabilities).toMatchObject({ webgpu: true, softwareGpuDetected: false, shaderF16: true });
  });

  it('reports no GPU without an adapter', async () => {
    stubAdapter(null);
    expect(await detectCapabilities()).toMatchObject({ webgpu: false, softwareGpuDetected: false });
  });
});

describe('getWasmThreads', () => {
  it.each([
    ['one without isolation', false, 8, 1],
    ['four at most', true, 8, 4],
    ['all cores of a small device', true, 2, 2],
    ['two when the browser hides the number of cores', true, undefined, 2],
  ])('uses %s', async (_name, crossOriginIsolated, hardwareConcurrency, expected) => {
    vi.stubGlobal('crossOriginIsolated', crossOriginIsolated);
    vi.stubGlobal('navigator', { hardwareConcurrency });
    expect(getWasmThreads()).toBe(expected);
    expect(await detectCapabilities()).toMatchObject({ crossOriginIsolated, wasmThreads: expected });
  });

  it('uses one when SharedArrayBuffer is missing', () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', undefined);
    expect(getWasmThreads()).toBe(1);
  });
});

describe('checkMemory', () => {
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Mobile/15E148';
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/19.0 Safari/605.1.15';

  it.each([
    ['2 GB', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', deviceMemory: 2 }],
    ['a phone of unknown size', { userAgent: IPHONE }],
    ['an iPad posing as a Mac', { userAgent: MAC, maxTouchPoints: 5 }],
    ['a mobile client hint', { userAgentData: { mobile: true } }],
  ])('refuses %s', (_name, navigator) => {
    vi.stubGlobal('navigator', navigator);
    expect(checkMemory()).toMatchObject({ reason: 'low-memory' });
  });

  it.each([
    ['a computer of unknown size', { userAgent: MAC, maxTouchPoints: 0 }],
    ['a phone with 8 GB', { userAgent: 'Mozilla/5.0 (Linux; Android 16) Mobile', deviceMemory: 8 }],
    ['no hints at all', {}],
  ])('allows %s', (_name, navigator) => {
    vi.stubGlobal('navigator', navigator);
    expect(checkMemory()).toBeNull();
  });
});

describe('model catalog', () => {
  it('has one complete entry per tier', () => {
    expect(SUPPORTED_MODELS.map(({ tier }) => tier)).toEqual([
      'compact',
      'balanced',
      'quality',
      'desktop-gpu',
    ]);
    for (const model of SUPPORTED_MODELS) {
      expect(model.license).toBe('Apache-2.0');
      expect(model.recommendedFor).not.toBe('');
      expect(model.bytes.q4f16).toBeLessThan(model.bytes.q4);
    }
  });

  it('names the files the way Transformers.js does', () => {
    expect(weightFileSuffix('int8')).toBe('/model_int8.onnx');
    expect(weightFileSuffix('q8')).toBe('/model_quantized.onnx');
    expect(weightFileSuffix('q4f16')).toBe('/model_q4f16.onnx');
  });

  it('uses q4 on WASM for models it does not know', () => {
    expect(getWasmDtype('someone/unknown-model')).toBe('q4');
    expect(describeDownloadSize('someone/unknown-model')).toBeNull();
    expect(describeDownloadSize(DEFAULT_MODEL_ID)).toBe('273–388 MB');
  });

  it('checks the memory a model needs', () => {
    vi.stubGlobal('navigator', { deviceMemory: 4 });
    expect(checkMemory(4)).toBeNull();
    expect(checkMemory(8)).toMatchObject({ reason: 'low-memory' });
  });
});

describe('recommendModel', () => {
  const GPU = { webgpu: true, shaderF16: true, wasm: true };
  const NO_GPU = { webgpu: false, shaderF16: false, wasm: true };

  it.each([
    ['desktop with WebGPU', { ...GPU, mobile: false, memoryGb: 8 }, 'desktop-gpu', 'webgpu', 'q4f16', false],
    ['desktop with WebGPU, unknown memory', { ...GPU, mobile: false, memoryGb: null }, 'balanced', 'webgpu', 'q4f16', false],
    ['desktop without shader-f16', { ...GPU, shaderF16: false, mobile: false, memoryGb: 8 }, 'balanced', 'webgpu', 'q4', false],
    ['desktop on WASM', { ...NO_GPU, mobile: false, memoryGb: 8 }, 'balanced', 'wasm', getWasmDtype(DEFAULT_MODEL_ID), false],
    ['phone with 4 GB', { ...GPU, mobile: true, memoryGb: 4 }, 'compact', 'webgpu', 'q4f16', false],
    ['phone with 8 GB', { ...GPU, mobile: true, memoryGb: 8 }, 'balanced', 'webgpu', 'q4f16', false],
    ['phone with 2 GB', { ...NO_GPU, mobile: true, memoryGb: 2 }, 'compact', 'wasm', getWasmDtype(SUPPORTED_MODELS[0]?.id ?? ''), true],
    ['phone of unknown size', { ...GPU, mobile: true, memoryGb: null }, 'compact', 'webgpu', 'q4f16', true],
    ['desktop with 2 GB', { ...NO_GPU, mobile: false, memoryGb: 2 }, 'compact', 'wasm', getWasmDtype(SUPPORTED_MODELS[0]?.id ?? ''), true],
  ])('%s', (_name, capabilities, tier, device, dtype, instantOnly) => {
    expect(recommendModel(capabilities)).toMatchObject({
      model: { tier },
      target: { device, dtype },
      instantOnly,
    });
  });

  it('treats a software GPU as WASM', async () => {
    const requestAdapter = async () => ({
      features: new Set(['shader-f16']),
      info: { architecture: 'swiftshader' },
    });
    vi.stubGlobal('navigator', { gpu: { requestAdapter }, deviceMemory: 8 });
    expect(recommendModel(await detectCapabilities())).toMatchObject({
      model: { id: DEFAULT_MODEL_ID },
      target: { device: 'wasm' },
    });
  });

  it('has no target where nothing can run', () => {
    const nothing = { webgpu: false, shaderF16: false, wasm: false, mobile: false, memoryGb: 8 };
    expect(recommendModel(nothing).target).toBeNull();
  });

  it('never makes a larger download the default', () => {
    expect(getDefaultModelId({ mobile: false, memoryGb: 32 })).toBe(DEFAULT_MODEL_ID);
    expect(getDefaultModelId({ mobile: false, memoryGb: null })).toBe(DEFAULT_MODEL_ID);
    expect(getDefaultModelId({ mobile: true, memoryGb: 4 })).toContain('135M');
    expect(getDefaultModelId({ mobile: true, memoryGb: null })).toContain('135M');
  });
});

describe('checkStorage', () => {
  const size = getDownloadBytes(DEFAULT_MODEL_ID, 'q4') ?? 0;
  const weights = `https://huggingface.co/${DEFAULT_MODEL_ID}/resolve/main/onnx/model_q4.onnx`;

  function stubStorage(free: number, cachedUrls: string[] = []): void {
    const estimate = async () => ({ quota: free + 1_000, usage: 1_000 });
    vi.stubGlobal('navigator', { storage: { estimate } });
    vi.stubGlobal('caches', {
      has: async () => cachedUrls.length > 0,
      open: async () => ({ keys: async () => cachedUrls.map((url) => ({ url })) }),
    });
  }

  it('refuses a download that does not fit', async () => {
    stubStorage(100_000_000);
    const block = await checkStorage(DEFAULT_MODEL_ID, 'q4');
    expect(block).toMatchObject({ reason: 'insufficient-storage', availableBytes: 100_000_000 });
    expect(block?.requiredBytes).toBeGreaterThan(size);
    expect(block?.message).toContain('100 MB');
  });

  it('wants some headroom', async () => {
    stubStorage(size);
    expect(await checkStorage(DEFAULT_MODEL_ID, 'q4')).not.toBeNull();
    stubStorage(size * 1.2);
    expect(await checkStorage(DEFAULT_MODEL_ID, 'q4')).toBeNull();
  });

  it('needs no space for weights that are cached, but does for another dtype', async () => {
    stubStorage(0, [weights]);
    expect(await checkStorage(DEFAULT_MODEL_ID, 'q4')).toBeNull();
    expect(await checkStorage(DEFAULT_MODEL_ID, 'q4f16')).not.toBeNull();
  });

  it('allows what it cannot judge', async () => {
    stubStorage(0);
    expect(await checkStorage('someone/unknown-model', 'q4')).toBeNull();
    vi.stubGlobal('navigator', {});
    expect(await estimateFreeStorage()).toBeNull();
    expect(await checkStorage(DEFAULT_MODEL_ID, 'q4')).toBeNull();
  });
});
