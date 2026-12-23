import { clearModelCache } from './cache';
import { checkMemory } from './device';
import { answerFromKnowledge, limitQuestion, retrieveKnowledge, toCitation } from './fallback';
import { createGroundingCheck } from './grounding';
import { BRANDON_PORTFOLIO_KNOWLEDGE, buildSystemPrompt, formatFacts } from './knowledge/portfolio';
import { DEFAULT_MODEL_ID } from './models';
import type {
  AskOptions,
  AskResponse,
  Citation,
  GenerationMetrics,
  KnowledgeEntry,
  LoadBlock,
  PreloadOptions,
  SLMStateListener,
  SLMStateSnapshot,
  WebSLMConfig,
  WorkerEvent,
  WorkerLike,
  WorkerRequest,
} from './types';

export interface WebSLMClient {
  /**
   * Downloads and starts the model. Resolves when it is ready and rejects when it
   * cannot load. Calling it again joins the load in progress, resumes a paused one,
   * or retries after an error. An explicit call is honoured even with data saver on.
   * Rejects without downloading, and sets `blocked` in the state, on devices with too little
   * memory or storage. `ignoreLimits` skips that check.
   */
  preload(options?: PreloadOptions): Promise<void>;
  /** Pauses the download, or cancels a scheduled idle preload. */
  pausePreload(): void;
  resumePreload(): void;
  /**
   * Answers with the SLM when it is ready and from the knowledge pack otherwise.
   * Questions the pack does not cover, and entries marked `exact`, never use the SLM.
   * One answer is generated at a time: a new question stops the previous one.
   */
  ask(question: string, options?: AskOptions): Promise<AskResponse>;
  /** Stops the current answer, which resolves with the checked text generated so far. */
  abort(): void;
  /** Immutable snapshot; the reference only changes when the state does. */
  getStatus(): SLMStateSnapshot;
  /** Calls the listener now and on every change. Returns the unsubscribe function. */
  subscribe(listener: SLMStateListener): () => void;
  /** Deletes downloaded model files. A model already in memory keeps working. */
  clearCache(): Promise<void>;
  destroy(): void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingAnswer {
  id: string;
  receive: (token: string) => void;
  /** Settles with the finished answer, if its details are in the facts. */
  complete: (text: string, metrics: GenerationMetrics | undefined) => void;
  /** Settles with the checked part of the text so far. */
  stop: () => void;
  fail: (reason: string) => void;
}

const DEFAULT_TOP_K = 2;
const DEFAULT_MAX_NEW_TOKENS = 220;
/** Long enough for a fast GPU to answer first, short enough to feel immediate. */
const PREVIEW_DELAY_MS = 400;
const IDLE_TIMEOUT_MS = 10_000;
const IDLE_FALLBACK_DELAY_MS = 2_000;

const createDefaultWorker = (): WorkerLike =>
  // Vite needs this exact shape to bundle the worker.
  new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function isSaveDataEnabled(): boolean {
  if (typeof navigator === 'undefined') return false;
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
  return connection?.saveData === true;
}

/** Runs the callback when the page is idle. Returns a cancel function. */
function onIdle(callback: () => void): () => void {
  if (typeof requestIdleCallback === 'function') {
    const handle = requestIdleCallback(callback, { timeout: IDLE_TIMEOUT_MS });
    return () => cancelIdleCallback(handle);
  }
  const handle = setTimeout(callback, IDLE_FALLBACK_DELAY_MS);
  return () => clearTimeout(handle);
}

export function createWebSLM(config: WebSLMConfig = {}): WebSLMClient {
  const knowledge = config.knowledge ?? BRANDON_PORTFOLIO_KNOWLEDGE;
  const modelId = config.modelId ?? DEFAULT_MODEL_ID;
  const topK = config.topK ?? DEFAULT_TOP_K;
  const defaultMaxNewTokens = config.maxNewTokens ?? DEFAULT_MAX_NEW_TOKENS;
  const workersSupported = Boolean(config.workerFactory) || typeof Worker !== 'undefined';

  const listeners = new Set<SLMStateListener>();
  const cacheRequests = new Map<string, Deferred<void>>();
  let state: SLMStateSnapshot = {
    status: workersSupported ? 'idle' : 'fallback-only',
    device: 'fallback',
    dtype: null,
    modelId,
    progress: null,
    error: workersSupported ? null : 'Web Workers are not available in this environment.',
    blocked: null,
  };
  let worker: WorkerLike | null = null;
  let load: Deferred<void> | null = null;
  let pending: PendingAnswer | null = null;
  let cancelIdle: (() => void) | null = null;
  let nextId = 0;
  let destroyed = false;

  const createId = (): string => `${(nextId += 1)}`;
  const isModelReady = (): boolean => state.status === 'ready' || state.status === 'generating';

  function setState(patch: Partial<SLMStateSnapshot>): void {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch (error) {
        console.error('[web-slm] A state listener threw.', error);
      }
    }
  }

  function assertAlive(): void {
    if (destroyed) throw new Error('This web-slm client has been destroyed.');
  }

  // -- Worker ---------------------------------------------------------------

  function send(message: WorkerRequest): void {
    worker?.postMessage(message);
  }

  function startWorker(): void {
    if (worker) return;
    const created = (config.workerFactory ?? createDefaultWorker)();
    // Late events from a worker that has been replaced are ignored.
    created.addEventListener('message', (event) => {
      if (worker === created) handleEvent(event.data);
    });
    const onCrash = (event: Event): void => {
      if (worker !== created) return;
      event.preventDefault();
      const detail = (event as Partial<ErrorEvent>).message;
      dropWorker(detail ? `The model worker crashed: ${detail}` : 'The model worker failed to run.');
    };
    created.addEventListener('error', onCrash);
    created.addEventListener('messageerror', onCrash);
    worker = created;
  }

  /** Discards the worker and everything waiting on it. The next preload starts afresh. */
  function dropWorker(reason: string): void {
    worker?.terminate();
    worker = null;
    for (const request of cacheRequests.values()) request.reject(new Error(reason));
    cacheRequests.clear();
    failLoad(reason);
    pending?.fail(reason);
  }

  function failLoad(message: string, blocked: LoadBlock | null = null): void {
    const failed = load;
    load = null;
    setState({
      status: 'error',
      device: 'fallback',
      dtype: null,
      progress: null,
      error: message,
      blocked,
    });
    failed?.reject(new Error(message));
  }

  function handleEvent(event: WorkerEvent): void {
    switch (event.type) {
      case 'progress':
        // Chunks already in flight may still arrive after pausing.
        setState({
          progress: event.progress,
          ...(state.status === 'paused' ? {} : { status: 'downloading' as const }),
        });
        break;
      case 'loading':
        setState({ status: 'loading' });
        break;
      case 'ready': {
        const finished = load;
        load = null;
        setState({
          status: 'ready',
          device: event.device,
          dtype: event.dtype,
          progress: null,
          error: null,
        });
        finished?.resolve();
        break;
      }
      case 'load-error':
        failLoad(event.message, event.blocked);
        break;
      case 'token':
        if (pending?.id === event.id) pending.receive(event.token);
        break;
      case 'complete':
        if (pending?.id !== event.id) break;
        if (event.aborted) pending.stop();
        else pending.complete(event.text, event.metrics);
        break;
      case 'generate-error':
        if (pending?.id === event.id) pending.fail(event.message);
        break;
      case 'cache-cleared': {
        const request = cacheRequests.get(event.id);
        cacheRequests.delete(event.id);
        if (event.error) request?.reject(new Error(event.error));
        else request?.resolve();
        break;
      }
    }
  }

  // -- Preloading -----------------------------------------------------------

  function cancelIdlePreload(): boolean {
    const wasScheduled = cancelIdle !== null;
    cancelIdle?.();
    cancelIdle = null;
    return wasScheduled;
  }

  async function preload({ ignoreLimits = false }: PreloadOptions = {}): Promise<void> {
    assertAlive();
    cancelIdlePreload();
    if (state.status === 'fallback-only') throw new Error(state.error ?? 'The SLM is unavailable.');
    if (isModelReady()) return;
    if (load) {
      if (state.status === 'paused') {
        send({ type: 'resume' });
        setState({ status: 'downloading' });
      }
      return load.promise;
    }

    const lowMemory = ignoreLimits ? null : checkMemory();
    if (lowMemory) {
      failLoad(lowMemory.message, lowMemory);
      throw new Error(lowMemory.message);
    }

    try {
      startWorker();
    } catch (error) {
      // For example a cross-origin worker script or a strict CSP. Retrying cannot help.
      const message = `The model worker could not start: ${messageOf(error)}`;
      setState({ status: 'fallback-only', error: message, blocked: null });
      throw new Error(message);
    }
    const current = defer<void>();
    load = current;
    setState({ status: 'downloading', progress: null, error: null, blocked: null });
    send({ type: 'preload', modelId, ...(ignoreLimits ? { ignoreLimits } : {}) });
    return current.promise;
  }

  /** Failures are reported through the state, so nobody has to handle the promise. */
  function preloadInBackground(): void {
    preload().catch(() => {});
  }

  function pausePreload(): void {
    if (destroyed) return;
    const wasScheduled = cancelIdlePreload();
    if (load && state.status === 'downloading') {
      send({ type: 'pause' });
      setState({ status: 'paused' });
    } else if (wasScheduled) {
      setState({ status: 'paused' });
    }
  }

  function resumePreload(): void {
    if (!destroyed && state.status === 'paused') preloadInBackground();
  }

  // -- Asking ---------------------------------------------------------------

  function answerInstantly(question: string, options: AskOptions, startedAt: number): AskResponse {
    const answer = answerFromKnowledge(knowledge, question);
    const latencyMs = performance.now() - startedAt;
    options.onToken?.(answer.text, answer.text);
    return { ...answer, latencyMs };
  }

  function answerWithModel(
    question: string,
    entries: KnowledgeEntry[],
    options: AskOptions,
    startedAt: number,
  ): Promise<AskResponse> {
    pending?.stop();

    const { device } = state;
    const citations: Citation[] = entries.map(toCitation);
    const systemPrompt = buildSystemPrompt(knowledge, entries);
    // Without the question and the instructions, which would vouch for whatever they mention.
    const grounding = createGroundingCheck(`${knowledge.subject.name}\n${formatFacts(entries)}`);
    const id = createId();

    return new Promise((resolve) => {
      let received = '';
      /** The part of `received` that was checked and passed on. */
      let released = '';
      let settled = false;
      let previewTimer: ReturnType<typeof setTimeout> | undefined;

      const onAbort = (): void => abort();
      const settle = (response: AskResponse): void => {
        settled = true;
        clearTimeout(previewTimer);
        options.signal?.removeEventListener('abort', onAbort);
        pending = null;
        if (state.status === 'generating') setState({ status: 'ready' });
        resolve(response);
      };
      const fail = (reason: string): void => {
        const answer = answerFromKnowledge(knowledge, question);
        settle({ ...answer, latencyMs: performance.now() - startedAt, fallbackReason: reason });
      };

      const respond = (text: string, extra: Partial<AskResponse>): void =>
        settle({
          question,
          text,
          source: 'slm',
          device,
          latencyMs: performance.now() - startedAt,
          citations,
          ...extra,
        });
      const release = (checked: string): void => {
        if (checked.length <= released.length) return;
        const chunk = checked.slice(released.length);
        released = checked;
        if (checked.trim()) clearTimeout(previewTimer);
        options.onToken?.(chunk, checked);
      };

      pending = {
        id,
        fail,
        receive: (token) => {
          received += token;
          release(grounding.verifiedPrefix(received));
        },
        complete: (text, metrics) => {
          if (!text.trim()) {
            fail('The model returned an empty answer.');
            return;
          }
          const unsupported = grounding.findUnsupported(text);
          if (unsupported.length > 0) {
            fail(`The model added unverified details: ${unsupported.join(', ')}`);
            return;
          }
          // The end of the stream was held back in case it was the start of a detail.
          if (grounding.findUnsupported(received).length === 0) release(received);
          // `onToken` may have aborted or asked something else.
          if (!settled) respond(text, metrics ? { metrics } : {});
        },
        stop: () => {
          send({ type: 'abort', id });
          respond(released, { aborted: true });
        },
      };
      if (options.onPreview) {
        previewTimer = setTimeout(() => {
          const preview = answerFromKnowledge(knowledge, question);
          options.onPreview?.({ ...preview, latencyMs: performance.now() - startedAt });
        }, PREVIEW_DELAY_MS);
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      setState({ status: 'generating' });

      try {
        send({
          type: 'generate',
          id,
          systemPrompt,
          question: limitQuestion(question),
          maxNewTokens: options.maxNewTokens ?? defaultMaxNewTokens,
        });
      } catch (error) {
        fail(messageOf(error));
      }
    });
  }

  async function ask(question: string, options: AskOptions = {}): Promise<AskResponse> {
    assertAlive();
    options.signal?.throwIfAborted();
    const startedAt = performance.now();
    const trimmed = question.trim();
    if (!trimmed || options.instantOnly || !isModelReady()) {
      return answerInstantly(trimmed, options, startedAt);
    }
    const entries = retrieveKnowledge(knowledge, trimmed, topK).map(({ entry }) => entry);
    // With nothing to ground it, a small model would make something up.
    if (!entries[0] || entries[0].exact) return answerInstantly(trimmed, options, startedAt);
    return answerWithModel(trimmed, entries, options, startedAt);
  }

  /** Settles right away; the worker stops at its next token. */
  function abort(): void {
    pending?.stop();
  }

  // -- Housekeeping ---------------------------------------------------------

  async function clearCache(): Promise<void> {
    assertAlive();
    if (!worker) return clearModelCache();
    const id = createId();
    const request = defer<void>();
    cacheRequests.set(id, request);
    send({ type: 'clear-cache', id });
    return request.promise;
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    listeners.clear();
    cancelIdlePreload();
    abort();
    worker?.terminate();
    worker = null;
    const reason = new Error('This web-slm client has been destroyed.');
    load?.reject(reason);
    load = null;
    for (const request of cacheRequests.values()) request.reject(reason);
    cacheRequests.clear();
  }

  if (config.preloadOnIdle && workersSupported) {
    const blockedBySaveData = (config.respectSaveData ?? true) && isSaveDataEnabled();
    if (!blockedBySaveData) cancelIdle = onIdle(preloadInBackground);
  }

  return {
    preload,
    pausePreload,
    resumePreload,
    ask,
    abort,
    getStatus: () => state,
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
    clearCache,
    destroy,
  };
}
