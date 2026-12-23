import { clearModelCache } from './cache';
import { BUILT_IN_AI_LANGUAGES, detectBuiltInAI, getLanguageModel } from './device';
import { createTokenMeter } from './metrics';
import { buildUserPrompt } from './prompt';
import type { WorkerEvent, WorkerLike, WorkerRequest } from './types';

/**
 * Tier 0: Chrome's built-in model behind the same protocol as the model worker, so the client
 * treats its answers exactly alike. It runs on the page because workers do not have the API,
 * but the inference itself happens in a browser process and does not block anything.
 */

type GenerateRequest = Extract<WorkerRequest, { type: 'generate' }>;

/** One failed answer can be the question's fault. */
const MAX_FAILURES_IN_A_ROW = 2;
const CHARACTERS_PER_TOKEN = 4;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function createBuiltInAIWorker({ allowDownload = false } = {}): WorkerLike {
  const listeners = new Set<(event: MessageEvent<WorkerEvent>) => void>();
  const running = new Map<string, AbortController>();
  const lifetime = new AbortController();
  let failures = 0;

  const post = (event: WorkerEvent): void => {
    if (lifetime.signal.aborted) return;
    for (const listener of listeners) listener({ data: event } as MessageEvent<WorkerEvent>);
  };

  /** Checked before every session: `create()` would start a download if the model were gone. */
  async function requireModel(mayDownload: boolean) {
    const model = getLanguageModel();
    const status = await detectBuiltInAI();
    if (model && status === 'available') return model;
    if (model && status !== 'unavailable' && mayDownload) return model;
    throw new Error(`The browser's built-in model is ${model ? status : 'unavailable'}.`);
  }

  async function load(modelId: string): Promise<void> {
    try {
      const { api } = await requireModel(allowDownload);
      if (allowDownload && (await detectBuiltInAI()) !== 'available') {
        const session = await api.create({
          ...BUILT_IN_AI_LANGUAGES,
          signal: lifetime.signal,
          monitor: (monitor) =>
            monitor.addEventListener('downloadprogress', (event) => {
              // Chrome only tells the share, not the size.
              const { loaded } = event as ProgressEvent;
              const percent = Math.min(100, loaded * 100);
              post({
                type: 'progress',
                progress: { file: 'built-in model', loaded: 0, total: 0, percent },
              });
            }),
        });
        session.destroy();
      }
      post({ type: 'ready', modelId, device: 'browser-native', dtype: null });
    } catch (error) {
      post({ type: 'load-error', message: messageOf(error) });
    }
  }

  async function generate({ id, systemPrompt, question, earlier, maxNewTokens }: GenerateRequest) {
    const controller = new AbortController();
    const { signal } = controller;
    running.set(id, controller);
    const meter = createTokenMeter();
    const prompt = buildUserPrompt(question, earlier);
    let text = '';
    let isCreated = false;
    let session: Awaited<ReturnType<NonNullable<ReturnType<typeof getLanguageModel>>['api']['create']>> | undefined;

    try {
      const { api, legacy } = await requireModel(false);
      signal.throwIfAborted();
      // The facts are part of the system prompt, so every question gets its own session.
      session = await api.create({
        ...BUILT_IN_AI_LANGUAGES,
        initialPrompts: [{ role: 'system', content: systemPrompt }],
        signal,
      });
      isCreated = true;
      const { contextUsage: systemTokens = session.inputUsage } = session;
      const measured = Promise.resolve(
        session.measureContextUsage?.(prompt) ?? session.measureInputUsage?.(prompt),
      ).catch(() => undefined);

      const receive = (token: string): void => {
        if (!token) return;
        meter.addOutput(1);
        text += token;
        post({ type: 'token', id, token });
      };
      let chunks = 0;
      if (session.promptStreaming) {
        const reader = session.promptStreaming(prompt, { signal }).getReader();
        // There is no option for the length, and a chunk is about one token.
        while (chunks < maxNewTokens) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks += 1;
          // The old API repeats the whole text in every chunk.
          receive(legacy && value.startsWith(text) ? value.slice(text.length) : value);
        }
        if (chunks >= maxNewTokens) reader.cancel().catch(() => {});
      } else {
        receive(await session.prompt(prompt, { signal }));
      }
      signal.throwIfAborted();

      const promptTokens = (systemTokens ?? NaN) + ((await measured) ?? NaN);
      const outputTokens = (session.contextUsage ?? session.inputUsage ?? NaN) - promptTokens;
      meter.correct({
        promptTokens: Number.isFinite(promptTokens)
          ? promptTokens
          : Math.ceil((systemPrompt.length + prompt.length) / CHARACTERS_PER_TOKEN),
        ...(outputTokens > 0 ? { outputTokens } : {}),
      });
      failures = 0;
      post({ type: 'complete', id, text: text.trim(), aborted: false, metrics: meter.read() });
    } catch (error) {
      if (signal.aborted) {
        post({ type: 'complete', id, text: text.trim(), aborted: true });
        return;
      }
      failures += 1;
      post({ type: 'generate-error', id, message: messageOf(error) });
      if (!isCreated || failures >= MAX_FAILURES_IN_A_ROW) {
        post({ type: 'load-error', message: messageOf(error) });
      }
    } finally {
      running.delete(id);
      session?.destroy();
    }
  }

  return {
    postMessage(message) {
      switch (message.type) {
        case 'init':
        case 'preload':
          void load(message.modelId);
          break;
        case 'generate':
          void generate(message);
          break;
        case 'abort':
          running.get(message.id)?.abort();
          break;
        case 'clear-cache':
          clearModelCache().then(
            () => post({ type: 'cache-cleared', id: message.id }),
            (error: unknown) =>
              post({ type: 'cache-cleared', id: message.id, error: messageOf(error) }),
          );
          break;
        // The browser owns the download, which cannot be paused.
        case 'pause':
        case 'resume':
          break;
      }
    },
    terminate() {
      lifetime.abort();
      for (const controller of running.values()) controller.abort();
      listeners.clear();
    },
    addEventListener(type: string, listener: (event: never) => void) {
      if (type === 'message') listeners.add(listener as (event: MessageEvent<WorkerEvent>) => void);
    },
  };
}
