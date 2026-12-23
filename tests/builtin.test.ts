import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebSLM } from '../src/client';
import { detectBuiltInAI } from '../src/device';
import type { WebSLMConfig, WorkerLike, WorkerRequest } from '../src/types';

const QUESTION = 'Tell me about Hearth';

interface FakeOptions {
  chunks?: string[];
  /** Leaves out `promptStreaming`. */
  streaming?: boolean;
  usage?: boolean;
  createError?: Error;
  promptError?: Error;
  /** Never finishes, so that it can be aborted. */
  hangs?: boolean;
}

/** `status` can be changed while a test runs. */
function fakeLanguageModel(status: string, options: FakeOptions = {}) {
  const { chunks = ['Hearth ', 'is a ', 'server.'], streaming = true, usage = true } = options;
  const destroy = vi.fn();
  const signals: AbortSignal[] = [];
  const api = {
    status,
    destroy,
    signals,
    availability: vi.fn(async () => api.status),
    create: vi.fn(async (create: { monitor?: (target: EventTarget) => void }) => {
      if (options.createError) throw options.createError;
      if (create.monitor) {
        const target = new EventTarget();
        create.monitor(target);
        target.dispatchEvent(Object.assign(new Event('downloadprogress'), { loaded: 0.5 }));
        api.status = 'available';
      }
      const session = {
        contextUsage: 100 as number | undefined,
        measureContextUsage: async () => 20,
        destroy,
        prompt: async (_input: string, { signal }: { signal: AbortSignal }) => {
          signals.push(signal);
          if (options.promptError) throw options.promptError;
          return chunks.join('');
        },
        promptStreaming: (_input: string, { signal }: { signal: AbortSignal }) => {
          signals.push(signal);
          return new ReadableStream<string>({
            start(controller) {
              if (options.promptError) return controller.error(options.promptError);
              for (const chunk of chunks) controller.enqueue(chunk);
              signal.addEventListener('abort', () => controller.error(signal.reason));
              if (options.hangs) return;
              if (usage) session.contextUsage = 100 + 20 + 7;
              controller.close();
            },
          });
        },
      };
      const { promptStreaming, contextUsage, measureContextUsage, ...rest } = session;
      if (!streaming) return { ...rest, contextUsage, measureContextUsage };
      if (!usage) return { ...rest, promptStreaming };
      return session;
    }),
  };
  return api;
}

function setup(model: object | null, config: WebSLMConfig = {}) {
  if (model) vi.stubGlobal('LanguageModel', model);
  const sent: WorkerRequest[] = [];
  const workerFactory = vi.fn(
    (): WorkerLike => ({
      postMessage: (message) => void sent.push(message),
      terminate: () => {},
      addEventListener: () => {},
    }),
  );
  return { client: createWebSLM({ workerFactory, ...config }), workerFactory, sent };
}

const isReady = (client: ReturnType<typeof createWebSLM>) =>
  vi.waitFor(() => expect(client.getStatus().status).toBe('ready'));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('detectBuiltInAI', () => {
  it.each(['available', 'downloadable', 'downloading', 'unavailable'])('reports %s', async (status) => {
    const model = fakeLanguageModel(status);
    vi.stubGlobal('LanguageModel', model);
    expect(await detectBuiltInAI()).toBe(status);
    expect(model.create).not.toHaveBeenCalled();
  });

  it('finds the API under its old name', async () => {
    vi.stubGlobal('ai', { languageModel: fakeLanguageModel('available') });
    expect(await detectBuiltInAI()).toBe('available');
  });

  it('is unavailable without the API, after an error, and for an unknown answer', async () => {
    expect(await detectBuiltInAI()).toBe('unavailable');
    vi.stubGlobal('LanguageModel', { availability: () => Promise.reject(new Error('blocked')) });
    expect(await detectBuiltInAI()).toBe('unavailable');
    vi.stubGlobal('LanguageModel', fakeLanguageModel('maybe'));
    expect(await detectBuiltInAI()).toBe('unavailable');
  });

  it('does not wait forever', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('LanguageModel', { availability: () => new Promise(() => {}) });
    const status = detectBuiltInAI();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await status).toBe('unavailable');
  });
});

describe('choosing the built-in model', () => {
  it('is used without a preload or a worker when it is available', async () => {
    const { client, workerFactory } = setup(fakeLanguageModel('available'));
    await isReady(client);
    expect(client.getStatus()).toMatchObject({
      device: 'browser-native',
      tier: 'browser-native',
      dtype: null,
      builtInAI: 'available',
    });
    await client.preload();
    expect(workerFactory).not.toHaveBeenCalled();
  });

  it.each(['downloadable', 'downloading', 'unavailable'])(
    'never downloads it on its own when %s, and loads the worker instead',
    async (status) => {
      const model = fakeLanguageModel(status);
      const { client, workerFactory, sent } = setup(model);
      const loading = client.preload();
      loading.catch(() => {});
      expect(client.getStatus().status).toBe('loading');
      await vi.waitFor(() => expect(workerFactory).toHaveBeenCalledOnce());
      expect(sent).toMatchObject([{ type: 'preload' }]);
      expect(client.getStatus()).toMatchObject({ status: 'downloading', builtInAI: status });
      expect((await client.ask(QUESTION)).source).toBe('instant-knowledge');
      expect(model.create).not.toHaveBeenCalled();
      client.destroy();
    },
  );

  it('stays idle without a preload when it is not available', async () => {
    const { client, workerFactory } = setup(fakeLanguageModel('downloadable'));
    await vi.waitFor(() => expect(client.getStatus().builtInAI).toBe('downloadable'));
    expect(client.getStatus().status).toBe('idle');
    expect(workerFactory).not.toHaveBeenCalled();
  });

  it('downloads it when asked to', async () => {
    const model = fakeLanguageModel('downloadable');
    const { client, workerFactory } = setup(model);
    await vi.waitFor(() => expect(client.getStatus().builtInAI).toBe('downloadable'));
    const percents = new Set<number | undefined>();
    client.subscribe(({ progress }) => percents.add(progress?.percent));
    await client.preload({ downloadBuiltInAI: true });
    expect(client.getStatus()).toMatchObject({ status: 'ready', builtInAI: 'available' });
    expect(percents).toContain(50);
    expect(model.create).toHaveBeenCalledOnce();
    expect(workerFactory).not.toHaveBeenCalled();
  });

  it('can be turned off', async () => {
    const model = fakeLanguageModel('available');
    const { client, workerFactory } = setup(model, { builtInAI: false });
    void client.preload();
    expect(workerFactory).toHaveBeenCalledOnce();
    expect(model.availability).not.toHaveBeenCalled();
    expect(client.getStatus().builtInAI).toBe('unavailable');
  });
});

describe('answers of the built-in model', () => {
  it('stream with the shared prompt, metrics and tier', async () => {
    const model = fakeLanguageModel('available');
    const { client } = setup(model);
    await isReady(client);
    const onToken = vi.fn();
    const answer = await client.ask(QUESTION, { onToken });
    expect(answer).toMatchObject({
      text: 'Hearth is a server.',
      source: 'slm',
      device: 'browser-native',
      tier: 'browser-native',
      metrics: { promptTokens: 120, outputTokens: 7 },
    });
    expect(answer.metrics?.ttftMs).toBeGreaterThanOrEqual(0);
    expect(answer.metrics).toHaveProperty('tokensPerSecond');
    expect(onToken.mock.calls.at(-1)?.[1]).toBe('Hearth is a server.');
    expect(onToken.mock.calls.length).toBeGreaterThan(1);
    expect(model.create.mock.calls[0]?.[0]).toMatchObject({
      initialPrompts: [
        { role: 'system', content: expect.stringContaining('embedded Arti Tor hidden service') },
      ],
      expectedOutputs: [{ type: 'text', languages: ['en'] }],
    });
    expect(model.destroy).toHaveBeenCalledOnce();
  });

  it('work without streaming', async () => {
    const { client } = setup(fakeLanguageModel('available', { streaming: false }));
    await isReady(client);
    expect(await client.ask(QUESTION)).toMatchObject({
      text: 'Hearth is a server.',
      tier: 'browser-native',
      metrics: { tokensPerSecond: null },
    });
  });

  it('work with the old API, which repeats the text in every chunk', async () => {
    const chunks = ['Hearth', 'Hearth is a', 'Hearth is a server.'];
    vi.stubGlobal('ai', { languageModel: fakeLanguageModel('available', { chunks }) });
    const { client } = setup(null);
    await isReady(client);
    expect((await client.ask(QUESTION)).text).toBe('Hearth is a server.');
  });

  it('keep chunks that repeat the text in the current API', async () => {
    const { client } = setup(fakeLanguageModel('available', { chunks: ['ha', 'ha', ' server'] }));
    await isReady(client);
    expect((await client.ask(QUESTION)).text).toBe('haha server');
  });

  it('estimate the tokens the browser does not report', async () => {
    const { client } = setup(fakeLanguageModel('available', { usage: false }));
    await isReady(client);
    const { metrics } = await client.ask(QUESTION);
    expect(metrics?.outputTokens).toBe(3);
    expect(metrics?.promptTokens).toBeGreaterThan(50);
  });

  it('end at maxNewTokens', async () => {
    const { client } = setup(fakeLanguageModel('available', { hangs: true }));
    await isReady(client);
    expect((await client.ask(QUESTION, { maxNewTokens: 2 })).text).toBe('Hearth is a');
  });

  it('are replaced when a detail is not in the facts, which is never shown', async () => {
    const chunks = ['Hearth ', 'has ', '5000 ', 'users at ', 'https://evil.test'];
    const { client } = setup(fakeLanguageModel('available', { chunks }));
    await isReady(client);
    const onToken = vi.fn();
    const answer = await client.ask(QUESTION, { onToken });
    expect(answer).toMatchObject({ source: 'instant-knowledge', tier: 'instant-knowledge' });
    expect(answer.fallbackReason).toContain('5000');
    expect(onToken.mock.calls.map(([token]) => token).join('')).toBe('Hearth has ');
  });

  it('show a preview while slow, and stop when aborted', async () => {
    const model = fakeLanguageModel('available', { chunks: [], hangs: true });
    const { client } = setup(model);
    await isReady(client);
    const onPreview = vi.fn();
    const controller = new AbortController();
    const answer = client.ask(QUESTION, { onPreview, signal: controller.signal });
    await vi.waitFor(() => expect(onPreview).toHaveBeenCalledOnce());
    controller.abort();
    expect(await answer).toMatchObject({ aborted: true, tier: 'browser-native' });
    expect(model.signals[0]?.aborted).toBe(true);
    await vi.waitFor(() => expect(model.destroy).toHaveBeenCalled());
    expect(client.getStatus().status).toBe('ready');
  });
});

describe('failures of the built-in model', () => {
  it('answer from the pack and make room for the worker when no session can be created', async () => {
    const model = fakeLanguageModel('available', { createError: new Error('no GPU') });
    const { client, workerFactory } = setup(model);
    await isReady(client);
    expect(await client.ask(QUESTION)).toMatchObject({
      source: 'instant-knowledge',
      fallbackReason: 'no GPU',
    });
    expect(client.getStatus()).toMatchObject({ status: 'idle', device: 'fallback' });
    // Nobody asked for the big download yet.
    expect(workerFactory).not.toHaveBeenCalled();
    void client.preload();
    expect(workerFactory).toHaveBeenCalledOnce();
  });

  it('do not start a download when the model was removed in the meantime', async () => {
    const model = fakeLanguageModel('available');
    const { client } = setup(model);
    await isReady(client);
    model.status = 'downloadable';
    expect((await client.ask(QUESTION)).source).toBe('instant-knowledge');
    expect(model.create).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(client.getStatus().builtInAI).toBe('downloadable'));
    expect(client.getStatus().status).toBe('idle');
  });

  it('give the model a second chance after one failed prompt', async () => {
    const { client } = setup(fakeLanguageModel('available', { promptError: new Error('filtered') }));
    await isReady(client);
    expect((await client.ask(QUESTION)).fallbackReason).toBe('filtered');
    expect(client.getStatus().status).toBe('ready');
    await client.ask(QUESTION);
    expect(client.getStatus().status).toBe('idle');
  });

  it('continue an idle preload with the worker', async () => {
    vi.stubGlobal('requestIdleCallback', undefined);
    const model = fakeLanguageModel('available', { createError: new Error('no GPU') });
    const { client, workerFactory } = setup(model, { preloadOnIdle: true });
    await isReady(client);
    vi.useFakeTimers();
    await client.ask(QUESTION);
    vi.runAllTimers();
    expect(workerFactory).toHaveBeenCalledOnce();
  });
});
