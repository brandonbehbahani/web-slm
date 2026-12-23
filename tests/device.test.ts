import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkStorage, estimateFreeStorage } from '../src/cache';
import { checkMemory, detectCapabilities, getWasmThreads, planLoadTargets } from '../src/device';
import { DEFAULT_MODEL_ID, getDownloadBytes } from '../src/models';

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
    expect(planLoadTargets(capabilities)).toEqual([{ device: 'wasm', dtype: 'q4' }]);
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
