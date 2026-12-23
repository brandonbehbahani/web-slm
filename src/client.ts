import { canShareAcrossTabs, createDeferredWorker } from './deferred';
import { checkMemory, detectBuiltInAI, getDeviceClass, getLanguageModel } from './device';
import {
  answerSearch,
  limitQuestion,
  recordSearch,
  searchKnowledge,
  toCitation,
  type SearchResult,
} from './fallback';
import { createGroundingCheck } from './grounding';
import type { HybridSearch } from './hybrid';
import { BRANDON_PORTFOLIO_KNOWLEDGE, buildSystemPrompt, formatFacts } from './knowledge/portfolio';
import { createConversationMemory } from './memory';
import { getDefaultModelId, getModelInfo } from './models';
import { requestPersistence } from './persistence';
import { analyzeQuestion, indexPack, knownShare, MIN_COVERAGE } from './retrieval';
import type {
  AskOptions,
  AskResponse,
  Citation,
  ConversationTurn,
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
   * Downloads and starts the model, and asks the browser to keep it. Resolves when it is ready
   * and rejects when it cannot load. An interrupted download continues where it stopped. Calling it again joins the load in progress, resumes a paused one,
   * or retries after an error. An explicit call is honoured even with data saver on.
   * Rejects without downloading, and sets `blocked` in the state, on devices with too little
   * memory or storage. `ignoreLimits` skips that check. Where Chrome's built-in model is ready,
   * it is used without a download, even before this is called.
   */
  preload(options?: PreloadOptions): Promise<void>;
  /** Pauses the download, or cancels a scheduled idle preload. */
  pausePreload(): void;
  resumePreload(): void;
  /**
   * Answers with the SLM when it is ready and from the knowledge pack otherwise.
   * Questions the pack does not cover, and entries marked `exact`, never use the SLM.
   * One answer is generated at a time: a new question stops the previous one.
   * Earlier questions are remembered, so "it" and "the second one" can refer to them.
   */
  ask(question: string, options?: AskOptions): Promise<AskResponse>;
  /** The questions remembered so far, oldest first. They are never stored or sent anywhere. */
  getHistory(): readonly ConversationTurn[];
  /** Forgets the conversation, so that the next question starts a new one. */
  clearHistory(): void;
  /** Stops the current answer, which resolves with the checked text generated so far. */
  abort(): void;
  /** Immutable snapshot; the reference only changes when the state does. */
  getStatus(): SLMStateSnapshot;
  /** Calls the listener now and on every change. Returns the unsubscribe function. */
  subscribe(listener: SLMStateListener): () => void;
  /** Deletes downloaded model files, also unfinished ones. A model already in memory keeps working. */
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
/**
 * Entries need this share of the best score to be given to the model. Stricter than for "Related"
 * in instant answers: a loosely related second entry doubles the wait, and distracts a small model.
 */
const PROMPT_RATIO = 0.75;
/** Long enough for a fast GPU to answer first, short enough to feel immediate. */
const PREVIEW_DELAY_MS = 400;
const IDLE_TIMEOUT_MS = 10_000;
const IDLE_FALLBACK_DELAY_MS = 2_000;

/** State without a model that can answer. */
const NOT_READY = {
  device: 'fallback',
  tier: 'instant-knowledge',
  dtype: null,
  progress: null,
} as const satisfies Partial<SLMStateSnapshot>;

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
  const modelId = config.modelId ?? getDefaultModelId(getDeviceClass());
  const topK = config.topK ?? DEFAULT_TOP_K;
  const defaultMaxNewTokens = config.maxNewTokens ?? DEFAULT_MAX_NEW_TOKENS;
  const workersSupported = Boolean(config.workerFactory) || typeof Worker !== 'undefined';

  const listeners = new Set<SLMStateListener>();
  const cacheRequests = new Map<string, Deferred<void>>();
  const sharesTabs = config.shareAcrossTabs ?? !config.workerFactory;
  let state: SLMStateSnapshot = {
    status: workersSupported ? 'idle' : 'fallback-only',
    device: 'fallback',
    tier: 'instant-knowledge',
    dtype: null,
    modelId,
    progress: null,
    error: workersSupported ? null : 'Web Workers are not available in this environment.',
    blocked: null,
    builtInAI: null,
    tabRole: 'standalone',
  };
  /** Runs the model: a real worker, one shared with other tabs, or the built-in model. */
  let worker: WorkerLike | null = null;
  let usesBuiltInAI = false;
  /** True while the browser is asked about its built-in model. */
  let isProbing = false;
  let load: Deferred<void> | null = null;
  let loadIgnoresLimits = false;
  /** Somebody asked for the model, as opposed to an idle preload. */
  let loadIsOptIn = false;
  let pending: PendingAnswer | null = null;
  let cancelIdle: (() => void) | null = null;
  let nextId = 0;
  let destroyed = false;

  const memory = createConversationMemory(knowledge);
  const embeddings = config.embeddings ?? false;
  const hasOwnEmbedder = typeof embeddings === 'object' && 'embed' in embeddings;
  /** Without a worker, only an embedder of the page itself can run. */
  const canEmbed = hasOwnEmbedder || workersSupported;
  /** The local model is a download too, so data saver holds it back until `preload()`. */
  let mayEmbed = hasOwnEmbedder || !((config.respectSaveData ?? true) && isSaveDataEnabled());
  let hybrid: Promise<HybridSearch | null> | null = null;
  /** Changes with every question and every stop, so that an outdated search is dropped. */
  let askCount = 0;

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

  /** Null when embeddings are off, which is the default. Nothing is loaded then. */
  function getHybrid(): Promise<HybridSearch | null> | null {
    if (!embeddings || !canEmbed || !mayEmbed) return null;
    hybrid ??= import('./hybrid').then(
      ({ createConfiguredSearch }) =>
        createConfiguredSearch(indexPack(knowledge), embeddings, config.workerFactory ?? createDefaultWorker),
      (error: unknown) => {
        console.warn('[web-slm] Searching by meaning could not be loaded.', error);
        return null;
      },
    );
    return hybrid;
  }

  // -- Worker ---------------------------------------------------------------

  function send(message: WorkerRequest): void {
    worker?.postMessage(message);
  }

  function createModelWorker(): WorkerLike {
    const create = config.workerFactory ?? createDefaultWorker;
    if (!sharesTabs || !canShareAcrossTabs()) return create();
    return createDeferredWorker(() =>
      import('./multitab').then(
        ({ createTabSharedWorker }) =>
          () =>
            createTabSharedWorker(modelId, create),
        (error: unknown) => {
          console.warn('[web-slm] Sharing between tabs could not be loaded.', error);
          return create;
        },
      ),
    );
  }

  function startWorker(create: () => WorkerLike): void {
    if (worker) return;
    const created = create();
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

  function discardWorker(reason: string): void {
    worker?.terminate();
    worker = null;
    usesBuiltInAI = false;
    for (const request of cacheRequests.values()) request.reject(new Error(reason));
    cacheRequests.clear();
  }

  /** Discards the worker and everything waiting on it. The next preload starts afresh. */
  function dropWorker(reason: string): void {
    discardWorker(reason);
    failLoad(reason);
    pending?.fail(reason);
  }

  /** The downloaded model takes over, but only if somebody asked for it. */
  function dropBuiltInAI(reason: string): void {
    discardWorker(reason);
    pending?.fail(reason);
    if (!workersSupported) {
      load?.reject(new Error(reason));
      load = null;
    }
    setState({
      ...NOT_READY,
      status: workersSupported ? 'idle' : 'fallback-only',
      error: null,
    });
    void detectBuiltInAI().then((builtInAI) => {
      if (!destroyed) setState({ builtInAI });
    });
    if (load) startModelWorker();
    else schedulePreload();
  }

  function failLoad(message: string, blocked: LoadBlock | null = null): void {
    const failed = load;
    load = null;
    setState({ ...NOT_READY, status: 'error', error: message, blocked });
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
        // Also follows `ready`, when the tab that ran the model is gone.
        setState({ ...NOT_READY, progress: state.progress, status: 'loading' });
        break;
      case 'tab-role':
        setState({ tabRole: event.role });
        break;
      case 'ready': {
        const finished = load;
        load = null;
        cancelIdlePreload();
        setState({
          status: pending ? 'generating' : 'ready',
          device: event.device,
          tier: usesBuiltInAI ? 'browser-native' : 'local-model',
          dtype: event.dtype,
          progress: null,
          error: null,
          blocked: null,
          ...(usesBuiltInAI ? { builtInAI: 'available' } : {}),
        });
        finished?.resolve();
        break;
      }
      case 'load-error':
        if (usesBuiltInAI) dropBuiltInAI(event.message);
        else if (event.unavailable) giveUp(event.message);
        else failLoad(event.message, event.blocked);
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

  /** For example a cross-origin worker script or a strict CSP. Retrying cannot help. */
  function giveUp(message: string): void {
    const failed = load;
    load = null;
    discardWorker(message);
    setState({ ...NOT_READY, status: 'fallback-only', error: message, blocked: null });
    failed?.reject(new Error(message));
  }

  function startModelWorker(): void {
    const lowMemory = loadIgnoresLimits ? null : checkMemory(getModelInfo(modelId)?.minRamGb);
    if (lowMemory) {
      failLoad(lowMemory.message, lowMemory);
      return;
    }
    try {
      startWorker(createModelWorker);
    } catch (error) {
      giveUp(`The model worker could not start: ${messageOf(error)}`);
      return;
    }
    setState({ status: 'downloading', progress: null, error: null, blocked: null });
    // Not awaited: the answer changes nothing about the download, and Firefox asks the visitor.
    if (loadIsOptIn) void requestPersistence();
    send({ type: 'preload', modelId, ...(loadIgnoresLimits ? { ignoreLimits: true } : {}) });
  }

  /** Loaded on demand, because most browsers never use it. Null if that fails. */
  async function loadBuiltInAI(): Promise<typeof import('./builtin') | null> {
    try {
      return await import('./builtin');
    } catch (error) {
      console.warn('[web-slm] The adapter for the built-in model could not be loaded.', error);
      return null;
    }
  }

  function startBuiltInAI({ createBuiltInAIWorker }: typeof import('./builtin'), allowDownload: boolean): void {
    startWorker(() => createBuiltInAIWorker({ allowDownload }));
    usesBuiltInAI = true;
    send({ type: 'preload', modelId });
  }

  /** The built-in model needs no download, so it is used as soon as it is known to be ready. */
  async function probeBuiltInAI(): Promise<void> {
    isProbing = true;
    const builtInAI = await detectBuiltInAI();
    const adapter = builtInAI === 'available' && !destroyed ? await loadBuiltInAI() : null;
    isProbing = false;
    if (destroyed) return;
    setState({ builtInAI });
    if (adapter) startBuiltInAI(adapter, false);
    else if (load) startModelWorker();
  }

  /** Chrome downloads its model. Only after the visitor asked for it. */
  async function downloadBuiltInAI(): Promise<void> {
    setState({ status: 'downloading', progress: null, error: null, blocked: null });
    const adapter = await loadBuiltInAI();
    if (destroyed) return;
    if (adapter) startBuiltInAI(adapter, true);
    else failLoad('The adapter for the built-in model could not be loaded.');
  }

  function preload(options: PreloadOptions = {}): Promise<void> {
    if (!destroyed) {
      mayEmbed = true;
      void getHybrid()?.then((search) => search?.warmUp());
    }
    return startLoad(options, true);
  }

  async function startLoad(
    { ignoreLimits = false, downloadBuiltInAI: wantsBuiltInAI = false }: PreloadOptions,
    isOptIn: boolean,
  ): Promise<void> {
    assertAlive();
    cancelIdlePreload();
    if (isModelReady()) return;
    if (load) {
      if (isOptIn && !loadIsOptIn) {
        loadIsOptIn = true;
        if (worker && !usesBuiltInAI) void requestPersistence();
      }
      if (state.status === 'paused') {
        send({ type: 'resume' });
        setState({ status: 'downloading' });
      }
      return load.promise;
    }
    const canDownloadBuiltInAI =
      wantsBuiltInAI &&
      (config.builtInAI ?? true) &&
      !worker &&
      (state.builtInAI === 'downloadable' || state.builtInAI === 'downloading');
    if (state.status === 'fallback-only' && !isProbing && !canDownloadBuiltInAI) {
      throw new Error(state.error ?? 'The SLM is unavailable.');
    }

    const current = defer<void>();
    load = current;
    loadIgnoresLimits = ignoreLimits;
    loadIsOptIn = isOptIn;
    if (canDownloadBuiltInAI) void downloadBuiltInAI();
    // The answer decides what to load. `probeBuiltInAI` continues from there.
    else if (isProbing || usesBuiltInAI) setState({ status: 'loading', error: null, blocked: null });
    else startModelWorker();
    return current.promise;
  }

  /** Failures are reported through the state, so nobody has to handle the promise. */
  function preloadInBackground(): void {
    startLoad({}, false).catch(() => {});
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

  function schedulePreload(): void {
    if (!config.preloadOnIdle || !workersSupported) return;
    const blockedBySaveData = (config.respectSaveData ?? true) && isSaveDataEnabled();
    if (!blockedBySaveData) cancelIdle = onIdle(preloadInBackground);
  }

  function resumePreload(): void {
    if (!destroyed && state.status === 'paused') preloadInBackground();
  }

  // -- Asking ---------------------------------------------------------------

  function answerInstantly(search: SearchResult, options: AskOptions, startedAt: number): AskResponse {
    const answer = answerSearch(search);
    const latencyMs = performance.now() - startedAt;
    options.onToken?.(answer.text, answer.text);
    return { ...answer, latencyMs };
  }

  function answerWithModel(
    search: SearchResult,
    entries: KnowledgeEntry[],
    options: AskOptions,
    startedAt: number,
  ): Promise<AskResponse> {
    pending?.stop();

    const { asked, resolved } = search;
    const { device, tier } = state;
    const citations: Citation[] = entries.map(toCitation);
    const systemPrompt = buildSystemPrompt(knowledge, entries);
    // Without the questions and the instructions, which would vouch for whatever they mention.
    const { name } = knowledge.subject;
    const grounding = createGroundingCheck(`${name}\n${formatFacts(entries)}`, name);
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
        const answer = answerSearch(search);
        settle({ ...answer, latencyMs: performance.now() - startedAt, fallbackReason: reason });
      };

      const respond = (text: string, extra: Partial<AskResponse>): void =>
        settle({
          question: asked,
          ...(resolved.question === asked ? {} : { resolvedQuestion: resolved.question }),
          text,
          source: 'slm',
          device,
          tier,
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
          if (grounding.leaksPrompt(text)) {
            fail('The model repeated its instructions or fell out of its role.');
            return;
          }
          const unsupported = grounding.findUnsupported(text);
          if (unsupported.length > 0) {
            fail(`The model added unverified details: ${unsupported.join(', ')}`);
            return;
          }
          // The end of the stream was held back in case it was the start of a detail.
          if (grounding.findUnsupported(received).length === 0 && !grounding.leaksPrompt(received)) {
            release(received);
          }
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
          const preview = answerSearch(search);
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
          question: limitQuestion(resolved.question),
          ...(resolved.earlier === undefined ? {} : { earlier: resolved.earlier }),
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
    const current = (askCount += 1);
    const trimmed = question.trim();
    let search = searchKnowledge(knowledge, trimmed, memory);
    const refining = getHybrid();
    if (refining) {
      search = (await (await refining)?.refine(search)) ?? search;
      assertAlive();
      if (current !== askCount || options.signal?.aborted) {
        return { ...answerSearch(search), text: '', citations: [], aborted: true };
      }
    }
    // Before the answer exists, because the next question may not wait for it.
    if (trimmed) recordSearch(memory, search);

    const least = (search.ranked[0]?.score ?? 0) * PROMPT_RATIO;
    const entries = search.ranked
      .filter(({ score }) => score >= least)
      .slice(0, Math.max(0, topK))
      .map(({ entry }) => entry);
    // With nothing to ground it, a small model would make something up. That includes a
    // follow-up whose topic is known, but which asks something the pack has no words for.
    const { rest } = search.resolved;
    const isCovered =
      !search.isGuess &&
      (rest === undefined || knownShare(search.index, analyzeQuestion(search.index, rest)) >= MIN_COVERAGE);
    if (options.instantOnly || !isModelReady() || !entries[0] || entries[0].exact || !isCovered) {
      return answerInstantly(search, options, startedAt);
    }
    return answerWithModel(search, entries, options, startedAt);
  }

  /** Settles right away; the worker stops at its next token. */
  function abort(): void {
    askCount += 1;
    pending?.stop();
  }

  // -- Housekeeping ---------------------------------------------------------

  async function clearCache(): Promise<void> {
    assertAlive();
    if (!worker) return (await import('./cache')).clearModelCache();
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
    void hybrid?.then((search) => search?.destroy());
    memory.clear();
    const reason = new Error('This web-slm client has been destroyed.');
    load?.reject(reason);
    load = null;
    for (const request of cacheRequests.values()) request.reject(reason);
    cacheRequests.clear();
  }

  if ((config.builtInAI ?? true) && getLanguageModel()) void probeBuiltInAI();
  else state = { ...state, builtInAI: 'unavailable' };
  schedulePreload();

  return {
    preload,
    pausePreload,
    resumePreload,
    ask,
    getHistory: () => memory.turns,
    clearHistory: () => memory.clear(),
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
