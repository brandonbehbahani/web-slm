import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebSLM } from '../src/client';
import type { WebSLMConfig, WorkerRequest } from '../src/types';

/** What the client asks of the browser before a download: persistence, and a fitting model. */
function setup(navigator: object, config: WebSLMConfig = {}) {
  const persist = vi.fn(async () => true);
  const storage = { persisted: async () => false, persist };
  vi.stubGlobal('navigator', { storage, ...navigator });
  const sent: WorkerRequest[] = [];
  const client = createWebSLM({
    workerFactory: () => ({
      postMessage: (message) => void sent.push(message),
      terminate: () => {},
      addEventListener: () => {},
    }),
    ...config,
  });
  return { client, persist, sent };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('persistent storage', () => {
  it('is requested when the visitor loads the model, and not before', async () => {
    const { client, persist } = setup({});
    await client.ask('Tell me about Hearth');
    expect(persist).not.toHaveBeenCalled();
    client.preload().catch(() => {});
    await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
    client.destroy();
  });

  it('is not requested by an idle preload, until the visitor joins it', async () => {
    vi.useFakeTimers();
    const { client, persist, sent } = setup({}, { preloadOnIdle: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toHaveLength(1);
    expect(persist).not.toHaveBeenCalled();
    client.preload().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(persist).toHaveBeenCalledOnce();
    client.destroy();
  });

  it('is not requested for a refused load', async () => {
    const { client, persist } = setup({ deviceMemory: 2 });
    await expect(client.preload()).rejects.toThrow('memory');
    expect(persist).not.toHaveBeenCalled();
  });

  it('does not affect the download when it fails', async () => {
    const storage = { persisted: () => Promise.reject(new Error('denied')) };
    const { client, sent } = setup({ storage });
    client.preload().catch(() => {});
    await Promise.resolve();
    expect(client.getStatus().status).toBe('downloading');
    expect(sent).toHaveLength(1);
    client.destroy();
  });
});

describe('default model', () => {
  const PHONE = 'Mozilla/5.0 (Linux; Android 16) Mobile';

  it.each([
    ['a computer', { deviceMemory: 8 }, '360M'],
    ['a phone with 4 GB', { userAgent: PHONE, deviceMemory: 4 }, '135M'],
    ['a phone of unknown size', { userAgent: PHONE }, '135M'],
  ])('fits %s', (_name, navigator, expected) => {
    const { client } = setup(navigator);
    expect(client.getStatus().modelId).toContain(expected);
  });

  it('is the one the page asks for, if it does', () => {
    const { client } = setup({ userAgent: PHONE }, { modelId: 'acme/tiny' });
    expect(client.getStatus().modelId).toBe('acme/tiny');
  });

  it('still needs the visitor to insist on a phone of unknown size', async () => {
    const { client, sent } = setup({ userAgent: PHONE });
    await expect(client.preload()).rejects.toThrow('phone or tablet');
    client.preload({ ignoreLimits: true }).catch(() => {});
    expect(sent).toEqual([
      { type: 'preload', modelId: 'HuggingFaceTB/SmolLM2-135M-Instruct', ignoreLimits: true },
    ]);
    client.destroy();
  });
});
