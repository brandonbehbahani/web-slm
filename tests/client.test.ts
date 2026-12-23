import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebSLM, type WebSLMClient } from '../src/client';
import { answerFromKnowledge } from '../src/fallback';
import { BRANDON_PORTFOLIO_KNOWLEDGE } from '../src/knowledge/portfolio';
import type { SLMStatus, WebSLMConfig, WorkerEvent, WorkerLike, WorkerRequest } from '../src/types';

class MockWorker implements WorkerLike {
  readonly sent: WorkerRequest[] = [];
  terminated = false;
  private readonly listeners = new Map<string, ((event: never) => void)[]>();

  postMessage(message: WorkerRequest): void {
    this.sent.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emit(data: WorkerEvent): void {
    for (const listener of this.listeners.get('message') ?? []) listener({ data } as never);
  }

  crash(message: string): void {
    const event = { message, preventDefault: () => {} };
    for (const listener of this.listeners.get('error') ?? []) listener(event as never);
  }

  last<T extends WorkerRequest['type']>(type: T): Extract<WorkerRequest, { type: T }> {
    const found = this.sent.findLast((message) => message.type === type);
    if (!found) throw new Error(`No "${type}" message was sent`);
    return found as Extract<WorkerRequest, { type: T }>;
  }
}

const PROGRESS = { file: 'onnx/model_q4.onnx', loaded: 50, total: 100, percent: 50 };

function setup(config: WebSLMConfig = {}) {
  const workers: MockWorker[] = [];
  const client = createWebSLM({
    workerFactory: () => {
      const worker = new MockWorker();
      workers.push(worker);
      return worker;
    },
    ...config,
  });
  return {
    client,
    workers,
    get worker(): MockWorker {
      const worker = workers.at(-1);
      if (!worker) throw new Error('No worker was created');
      return worker;
    },
  };
}

async function setupReady(config: WebSLMConfig = {}) {
  const context = setup(config);
  const loaded = context.client.preload();
  context.worker.emit({
    type: 'ready',
    modelId: context.client.getStatus().modelId,
    device: 'webgpu',
    dtype: 'q4f16',
  });
  await loaded;
  return context;
}

const status = (client: WebSLMClient): SLMStatus => client.getStatus().status;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('loading', () => {
  it('starts idle without creating a worker', () => {
    const { client, workers } = setup();
    expect(client.getStatus()).toMatchObject({
      status: 'idle',
      device: 'fallback',
      modelId: 'HuggingFaceTB/SmolLM2-360M-Instruct',
    });
    expect(workers).toHaveLength(0);
  });

  it('moves through downloading and loading to ready', async () => {
    const context = setup({ modelId: 'test/model' });
    const { client } = context;
    const seen: SLMStatus[] = [];
    client.subscribe((state) => {
      if (seen.at(-1) !== state.status) seen.push(state.status);
    });

    const loaded = client.preload();
    const joined = client.preload();
    expect(context.worker.sent).toEqual([{ type: 'preload', modelId: 'test/model' }]);
    context.worker.emit({ type: 'progress', progress: PROGRESS });
    expect(client.getStatus().progress).toEqual(PROGRESS);
    context.worker.emit({ type: 'loading' });
    context.worker.emit({ type: 'ready', modelId: 'test/model', device: 'wasm', dtype: 'q4' });
    await Promise.all([loaded, joined]);

    expect(seen).toEqual(['idle', 'downloading', 'loading', 'ready']);
    expect(client.getStatus()).toMatchObject({ device: 'wasm', dtype: 'q4', progress: null });
  });

  it('pauses and resumes the same download', async () => {
    const context = setup();
    const { client } = context;
    const loaded = client.preload();
    client.pausePreload();
    expect(status(client)).toBe('paused');
    context.worker.emit({ type: 'progress', progress: PROGRESS });
    expect(status(client)).toBe('paused');

    client.resumePreload();
    expect(status(client)).toBe('downloading');
    expect(context.worker.sent.map(({ type }) => type)).toEqual(['preload', 'pause', 'resume']);
    context.worker.emit({ type: 'ready', modelId: 'm', device: 'webgpu', dtype: 'q4f16' });
    await loaded;
    expect(context.workers).toHaveLength(1);
  });

  it('reports a load error and can retry', async () => {
    const context = setup();
    const { client } = context;
    const failed = client.preload();
    context.worker.emit({ type: 'load-error', message: 'offline' });
    await expect(failed).rejects.toThrow('offline');
    expect(client.getStatus()).toMatchObject({ status: 'error', error: 'offline' });
    expect((await client.ask('Tell me about Hearth')).source).toBe('instant-knowledge');

    const retried = client.preload();
    expect(client.getStatus()).toMatchObject({ status: 'downloading', error: null });
    context.worker.emit({ type: 'ready', modelId: 'm', device: 'wasm', dtype: 'q4' });
    await retried;
    expect(status(client)).toBe('ready');
  });

  it('replaces a crashed worker on the next preload', async () => {
    const context = setup();
    const failed = context.client.preload();
    const first = context.worker;
    first.crash('out of memory');
    await expect(failed).rejects.toThrow('out of memory');
    expect(first.terminated).toBe(true);

    void context.client.preload();
    expect(context.workers).toHaveLength(2);
    first.emit({ type: 'ready', modelId: 'm', device: 'wasm', dtype: 'q4' });
    expect(status(context.client)).toBe('downloading');
  });

  it('switches to fallback-only when a worker cannot be created', async () => {
    const { client } = setup({
      workerFactory: () => {
        throw new Error('blocked by CSP');
      },
    });
    await expect(client.preload()).rejects.toThrow('blocked by CSP');
    expect(status(client)).toBe('fallback-only');
    expect((await client.ask('How can I contact Brandon?')).text).toContain('@gmail.com');
  });
});

describe('preloadOnIdle', () => {
  it('preloads after the timeout when requestIdleCallback is missing', () => {
    vi.useFakeTimers();
    const { workers } = setup({ preloadOnIdle: true });
    expect(workers).toHaveLength(0);
    vi.runAllTimers();
    expect(workers).toHaveLength(1);
  });

  it('uses requestIdleCallback when available', () => {
    const requestIdle = vi.fn((callback: () => void) => {
      callback();
      return 1;
    });
    vi.stubGlobal('requestIdleCallback', requestIdle);
    vi.stubGlobal('cancelIdleCallback', vi.fn());
    expect(setup({ preloadOnIdle: true }).workers).toHaveLength(1);
    expect(requestIdle).toHaveBeenCalledOnce();
  });

  it('respects data saver, but not for an explicit preload', () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { connection: { saveData: true } });
    const { client, workers } = setup({ preloadOnIdle: true });
    vi.runAllTimers();
    expect(workers).toHaveLength(0);
    void client.preload();
    expect(workers).toHaveLength(1);
  });

  it('can be paused before it starts', () => {
    vi.useFakeTimers();
    const { client, workers } = setup({ preloadOnIdle: true });
    client.pausePreload();
    vi.runAllTimers();
    expect(workers).toHaveLength(0);
    expect(status(client)).toBe('paused');
    client.resumePreload();
    expect(workers).toHaveLength(1);
  });
});

describe('ask', () => {
  it('answers from the knowledge pack while idle, downloading, loading and paused', async () => {
    const context = setup();
    const { client } = context;
    const expectInstant = async (expected: SLMStatus): Promise<void> => {
      expect(status(client)).toBe(expected);
      const onToken = vi.fn();
      const answer = await client.ask('Tell me about Hearth', { onToken });
      expect(answer).toMatchObject({ source: 'instant-knowledge', device: 'fallback' });
      expect(onToken).toHaveBeenCalledExactlyOnceWith(answer.text, answer.text);
    };

    await expectInstant('idle');
    void client.preload();
    await expectInstant('downloading');
    client.pausePreload();
    await expectInstant('paused');
    client.resumePreload();
    context.worker.emit({ type: 'loading' });
    await expectInstant('loading');
    expect(context.worker.sent.some(({ type }) => type === 'generate')).toBe(false);
  });

  it('streams a grounded answer from the worker when ready', async () => {
    const { client, worker } = await setupReady({ maxNewTokens: 64 });
    const onToken = vi.fn();
    const answer = client.ask('Tell me about Hearth', { onToken });
    expect(status(client)).toBe('generating');

    const request = worker.last('generate');
    expect(request).toMatchObject({ question: 'Tell me about Hearth', maxNewTokens: 64 });
    expect(request.systemPrompt).toContain('embedded Arti Tor hidden service');

    worker.emit({ type: 'token', id: 'someone-else', token: 'ignored' });
    worker.emit({ type: 'token', id: request.id, token: 'Hearth ' });
    worker.emit({ type: 'token', id: request.id, token: 'is a server.' });
    worker.emit({ type: 'complete', id: request.id, text: 'Hearth is a server.', aborted: false });

    const response = await answer;
    expect(response).toMatchObject({
      text: 'Hearth is a server.',
      source: 'slm',
      device: 'webgpu',
    });
    expect(response.citations[0]?.id).toBe('project-hearth');
    expect(response.aborted).toBeUndefined();
    expect(onToken.mock.calls).toEqual([
      ['Hearth ', 'Hearth '],
      ['is a server.', 'Hearth is a server.'],
    ]);
    expect(status(client)).toBe('ready');
  });

  it('can skip the model with instantOnly', async () => {
    const { client } = await setupReady();
    expect((await client.ask('Hearth', { instantOnly: true })).source).toBe('instant-knowledge');
  });

  it('resolves with the partial text on abort and ignores late tokens', async () => {
    const { client, worker } = await setupReady();
    const onToken = vi.fn();
    const answer = client.ask('Tell me about Hearth', { onToken });
    const { id } = worker.last('generate');
    worker.emit({ type: 'token', id, token: 'Partial' });
    client.abort();
    worker.emit({ type: 'token', id, token: ' late' });

    expect(await answer).toMatchObject({ text: 'Partial', source: 'slm', aborted: true });
    expect(worker.last('abort')).toEqual({ type: 'abort', id });
    expect(onToken).toHaveBeenCalledTimes(1);
    expect(status(client)).toBe('ready');
  });

  it('settles once when the last chunk triggers an abort', async () => {
    const { client, worker } = await setupReady();
    const answer = client.ask('Tell me about Hearth', {
      onToken: (_token, text) => {
        if (text.includes('2026')) client.abort();
      },
    });
    const { id } = worker.last('generate');
    worker.emit({ type: 'token', id, token: 'Since 2026' });
    worker.emit({ type: 'complete', id, text: 'Since 2026', aborted: false });
    expect(await answer).toMatchObject({ text: 'Since 2026', aborted: true });
    expect(status(client)).toBe('ready');
  });

  it('supports AbortSignal', async () => {
    const { client, worker } = await setupReady();
    const controller = new AbortController();
    const answer = client.ask('Tell me about Hearth', { signal: controller.signal });
    controller.abort();
    expect((await answer).aborted).toBe(true);
    expect(worker.last('abort').id).toBe(worker.last('generate').id);
    await expect(client.ask('Again', { signal: controller.signal })).rejects.toThrow();
  });

  it('stops the previous answer when a new question arrives', async () => {
    const { client, worker } = await setupReady();
    const first = client.ask('Tell me about Hearth');
    const second = client.ask('Tell me about TidepoolHub');
    expect((await first).aborted).toBe(true);
    expect(status(client)).toBe('generating');

    const { id } = worker.last('generate');
    worker.emit({ type: 'complete', id, text: 'A protocol.', aborted: false });
    expect(await second).toMatchObject({ text: 'A protocol.', source: 'slm' });
  });

  it.each([
    ['a generation error', 'GPU device lost'],
    ['an empty answer', 'The model returned an empty answer.'],
  ])('falls back to the knowledge pack after %s', async (kind, reason) => {
    const { client, worker } = await setupReady();
    const answer = client.ask('Is Brandon available for hire?');
    const { id } = worker.last('generate');
    if (kind === 'a generation error') {
      worker.emit({ type: 'generate-error', id, message: reason });
    } else {
      worker.emit({ type: 'complete', id, text: ' ', aborted: false });
    }
    const response = await answer;
    expect(response).toMatchObject({ source: 'instant-knowledge', fallbackReason: reason });
    expect(response.text).toContain('brandonbehbahani@gmail.com');
    expect(status(client)).toBe('ready');
  });

  it('replaces an answer that contains details missing from the facts', async () => {
    const { client, worker } = await setupReady();
    const answer = client.ask('Tell me about Hearth');
    const { id } = worker.last('generate');
    const text = 'Hearth has 5000 users, see https://hearth.example.com.';
    worker.emit({ type: 'complete', id, text, aborted: false });
    const response = await answer;
    expect(response.source).toBe('instant-knowledge');
    expect(response.fallbackReason).toContain('https://hearth.example.com');
    expect(response.fallbackReason).toContain('5000');
  });

  it.each(['How can I contact Brandon?', 'What projects has he built?', 'Does he have a PhD?'])(
    'does not use the model for "%s"',
    async (question) => {
      const { client, worker } = await setupReady();
      expect((await client.ask(question)).source).toBe('instant-knowledge');
      expect(worker.sent.some(({ type }) => type === 'generate')).toBe(false);
    },
  );

  it('falls back when the worker crashes while generating', async () => {
    const { client, worker } = await setupReady();
    const answer = client.ask('Tell me about Hearth');
    worker.crash('boom');
    expect((await answer).source).toBe('instant-knowledge');
    expect(client.getStatus()).toMatchObject({ status: 'error', device: 'fallback' });
  });
});

describe('instant preview', () => {
  const question = 'Tell me about Hearth';

  async function askWithPreview() {
    vi.useFakeTimers();
    const context = await setupReady();
    const onPreview = vi.fn();
    const onToken = vi.fn();
    const answer = context.client.ask(question, { onPreview, onToken });
    const { id } = context.worker.last('generate');
    return { ...context, worker: context.worker, onPreview, onToken, answer, id };
  }

  it('shows the pack answer when the model is slow, then resolves with the model answer', async () => {
    const { worker, onPreview, onToken, answer, id } = await askWithPreview();
    vi.advanceTimersByTime(399);
    expect(onPreview).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onPreview).toHaveBeenCalledOnce();
    expect(onPreview.mock.calls[0]?.[0]).toMatchObject({
      source: 'instant-knowledge',
      text: answerFromKnowledge(BRANDON_PORTFOLIO_KNOWLEDGE, question).text,
    });
    expect(onToken).not.toHaveBeenCalled();

    worker.emit({ type: 'complete', id, text: 'Hearth is a server.', aborted: false });
    expect(await answer).toMatchObject({ source: 'slm', text: 'Hearth is a server.' });
    vi.runAllTimers();
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it('is skipped when checked text arrives in time', async () => {
    const { client, worker, onPreview, id } = await askWithPreview();
    worker.emit({ type: 'token', id, token: 'Hearth ' });
    vi.runAllTimers();
    expect(onPreview).not.toHaveBeenCalled();
    client.abort();
  });

  it('still appears when the first text is held back', async () => {
    const { client, worker, onPreview, id } = await askWithPreview();
    worker.emit({ type: 'token', id, token: 'https://evil.test ' });
    vi.advanceTimersByTime(400);
    expect(onPreview).toHaveBeenCalledOnce();
    client.abort();
  });

  it('does not appear after an abort', async () => {
    const { client, onPreview, answer } = await askWithPreview();
    client.abort();
    vi.runAllTimers();
    expect((await answer).aborted).toBe(true);
    expect(onPreview).not.toHaveBeenCalled();
  });

  it('is never used for instant answers', async () => {
    vi.useFakeTimers();
    const onPreview = vi.fn();
    await setup().client.ask(question, { onPreview });
    vi.runAllTimers();
    expect(onPreview).not.toHaveBeenCalled();
  });
});

describe('device limits', () => {
  const PHONE = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Mobile/15E148' };

  it('does not load on a phone unless told to', async () => {
    vi.stubGlobal('navigator', PHONE);
    const context = setup();
    const { client, workers } = context;
    await expect(client.preload()).rejects.toThrow('memory');
    expect(client.getStatus()).toMatchObject({ status: 'error', blocked: { reason: 'low-memory' } });
    expect(workers).toHaveLength(0);
    expect((await client.ask('Tell me about Hearth')).source).toBe('instant-knowledge');

    void client.preload({ ignoreLimits: true });
    expect(context.worker.sent).toMatchObject([{ type: 'preload', ignoreLimits: true }]);
    expect(client.getStatus()).toMatchObject({ status: 'downloading', blocked: null });
  });

  it('does not preload on idle on a phone', () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', PHONE);
    const { workers } = setup({ preloadOnIdle: true });
    vi.runAllTimers();
    expect(workers).toHaveLength(0);
  });

  it('passes on a storage limit found by the worker', async () => {
    const context = setup();
    const loading = context.client.preload();
    const blocked = { reason: 'insufficient-storage', message: 'Too little space' } as const;
    context.worker.emit({ type: 'load-error', message: blocked.message, blocked });
    await expect(loading).rejects.toThrow('Too little space');
    expect(context.client.getStatus()).toMatchObject({ status: 'error', blocked });

    void context.client.preload();
    expect(context.client.getStatus().blocked).toBeNull();
  });
});

describe('metrics', () => {
  const metrics = { promptTokens: 300, outputTokens: 12, ttftMs: 900, tokensPerSecond: 8 };

  it('are returned with a model answer', async () => {
    const { client, worker } = await setupReady();
    const answer = client.ask('Tell me about Hearth');
    const { id } = worker.last('generate');
    worker.emit({ type: 'complete', id, text: 'A server.', aborted: false, metrics });
    expect((await answer).metrics).toEqual(metrics);
  });

  it('are left out when the pack answers instead', async () => {
    const { client, worker } = await setupReady();
    const answer = client.ask('Tell me about Hearth');
    const { id } = worker.last('generate');
    worker.emit({ type: 'complete', id, text: 'It has 9000 users.', aborted: false, metrics });
    expect((await answer).metrics).toBeUndefined();
  });
});

describe('housekeeping', () => {
  it('clears the cache through the worker', async () => {
    const { client, worker } = await setupReady();
    const cleared = client.clearCache();
    worker.emit({ type: 'cache-cleared', id: worker.last('clear-cache').id });
    await cleared;

    const failed = client.clearCache();
    worker.emit({ type: 'cache-cleared', id: worker.last('clear-cache').id, error: 'denied' });
    await expect(failed).rejects.toThrow('denied');
  });

  it('clears the cache directly when there is no worker', async () => {
    const remove = vi.fn(async () => true);
    vi.stubGlobal('caches', { delete: remove });
    const { client, workers } = setup();
    await client.clearCache();
    expect(remove).toHaveBeenCalledWith('transformers-cache');
    expect(workers).toHaveLength(0);
  });

  it('stops notifying after unsubscribe', () => {
    const { client } = setup();
    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);
    unsubscribe();
    void client.preload();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('settles everything on destroy', async () => {
    const context = setup();
    const loading = context.client.preload();
    context.client.destroy();
    await expect(loading).rejects.toThrow('destroyed');
    expect(context.worker.terminated).toBe(true);
    await expect(context.client.ask('Hearth')).rejects.toThrow('destroyed');
  });
});
