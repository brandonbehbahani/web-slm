/// <reference lib="webworker" />
import {
  AutoModel,
  AutoModelForCausalLM,
  AutoTokenizer,
  DynamicCache,
  env,
  InterruptableStoppingCriteria,
  mean_pooling,
  Tensor,
  TextStreamer,
  type PreTrainedModel,
  type PreTrainedTokenizer,
  type ProgressInfo,
} from '@huggingface/transformers';
import { checkStorage, clearModelCache, modelCache } from './cache';
import { detectCapabilities, getWasmThreads, planLoadTargets, type LoadTarget } from './device';
import { createPrefixCache, type KVData, type ReusedPrefix } from './kvcache';
import { createTokenMeter } from './metrics';
import { getWasmDtype } from './models';
import { getRuntimePaths } from './ort';
import { buildUserPrompt } from './prompt';
import { fetchThroughStorage, isWeightFile, saveDownloads } from './storage';
import type { LoadBlock, WorkerEvent, WorkerRequest } from './types';
import { yieldToMessages } from './yield';

/**
 * Dedicated worker that owns the model. The page only exchanges the messages in
 * `WorkerRequest` / `WorkerEvent` with it, so inference never blocks the UI thread.
 */

env.allowLocalModels = false;
env.useCustomCache = true;
env.customCache = modelCache;
// Hashed files on our own origin are the job of the HTTP cache and the Service Worker.
env.useWasmCache = false;
if (env.backends.onnx.wasm) {
  // Set explicitly: the runtime's own default uses only half of the cores.
  env.backends.onnx.wasm.numThreads = getWasmThreads();
  env.backends.onnx.wasm.wasmPaths = getRuntimePaths(env.backends.onnx.wasm.wasmPaths);
}

const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = (event: WorkerEvent): void => scope.postMessage(event);
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// ---------------------------------------------------------------------------
// Pausable downloads
// ---------------------------------------------------------------------------

/**
 * Transformers.js has no pause API, so model responses are read through a gate.
 * While it is closed nothing reads the body and backpressure stalls the transfer.
 * Resuming continues where it stopped. Weights are also written to disk as they arrive, so they
 * survive a connection that breaks or a tab that closes meanwhile.
 */
const downloadGate = {
  opened: Promise.resolve(),
  release: null as (() => void) | null,
  pause(): void {
    if (this.release) return;
    this.opened = new Promise((resolve) => {
      this.release = resolve;
    });
  },
  resume(): void {
    this.release?.();
    this.release = null;
  },
};

// Transformers.js keeps its own reference to `fetch`, so replacing the global has no effect.
env.fetch = async (input, init) => {
  if (!String(input).startsWith(env.remoteHost)) return fetch(input, init);

  await downloadGate.opened;
  // Transformers.js asks for single bytes to learn the size of a file. Those are not downloads.
  const isDownload = isWeightFile(String(input)) && !new Headers(init?.headers).has('range');
  const response = isDownload
    ? await fetchThroughStorage(String(input), init, (...request) => fetch(...request))
    : await fetch(input, init);
  if (!response.ok || !response.body) return response;

  const reader = response.body.getReader();
  const gated = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(controller) {
        await downloadGate.opened;
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return new Response(gated, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

const PROGRESS_INTERVAL_MS = 100;

/** Combines per-file download events into one throttled progress figure. */
function createProgressTracker() {
  const files = new Map<string, { loaded: number; total: number }>();
  const pendingWeights = new Set<string>();
  let lastPost = 0;
  let weightsDone = false;

  const report = (file: string): void => {
    let loaded = 0;
    let total = 0;
    let weightsLoaded = 0;
    let weightsTotal = 0;
    for (const [name, size] of files) {
      loaded += size.loaded;
      total += size.total;
      if (isWeightFile(name)) {
        weightsLoaded += size.loaded;
        weightsTotal += size.total;
      }
    }
    const percent = weightsTotal > 0 ? Math.min(100, (weightsLoaded / weightsTotal) * 100) : 0;
    post({ type: 'progress', progress: { file, loaded, total, percent } });
  };

  return {
    get weightsDone(): boolean {
      return weightsDone;
    },
    onProgress(info: ProgressInfo): void {
      if (info.status === 'initiate') {
        if (isWeightFile(info.file)) pendingWeights.add(info.file);
      } else if (info.status === 'progress') {
        files.set(info.file, { loaded: info.loaded, total: info.total });
        const now = performance.now();
        if (now - lastPost < PROGRESS_INTERVAL_MS && info.loaded < info.total) return;
        lastPost = now;
        report(info.file);
      } else if (info.status === 'done' && pendingWeights.delete(info.file)) {
        if (pendingWeights.size === 0) {
          weightsDone = true;
          post({ type: 'loading' });
        }
      }
    },
  };
}

interface LoadedModel {
  modelId: string;
  target: LoadTarget;
  tokenizer: PreTrainedTokenizer;
  model: PreTrainedModel;
}

let loaded: LoadedModel | null = null;
let loading: Promise<void> | null = null;

/**
 * WASM inference resolves through microtasks only, so an `abort` message would wait
 * until generation is over. Yielding a macrotask before each step lets it through.
 */
function yieldBetweenSteps(model: PreTrainedModel): void {
  const forward = model.forward.bind(model);
  model.forward = async (inputs) => {
    await yieldToMessages();
    return forward(inputs);
  };
}

async function loadTarget(
  modelId: string,
  target: LoadTarget,
  onProgress: (info: ProgressInfo) => void,
): Promise<LoadedModel> {
  const [tokenizer, model] = await Promise.all([
    AutoTokenizer.from_pretrained(modelId, { progress_callback: onProgress }),
    AutoModelForCausalLM.from_pretrained(modelId, { ...target, progress_callback: onProgress }),
  ]);
  if (target.device === 'wasm') {
    yieldBetweenSteps(model);
  } else {
    try {
      // Compiles the shaders now and proves that this GPU can really run the model.
      await model.generate({ ...tokenizer('Hi'), max_new_tokens: 1 });
    } catch (error) {
      await model.dispose();
      throw error;
    }
  }
  return { modelId, target, tokenizer, model };
}

/** Refusing to download is not a failure of the device, so the page is told the difference. */
class LoadBlockedError extends Error {
  constructor(readonly block: LoadBlock) {
    super(block.message);
  }
}

async function load(modelId: string, ignoreLimits: boolean): Promise<void> {
  if (loaded && loaded.modelId !== modelId) {
    await loaded.model.dispose();
    loaded = null;
    prefixCache.reset();
  }
  if (!loaded) {
    const targets = planLoadTargets(await detectCapabilities(), getWasmDtype(modelId));
    if (targets.length === 0) throw new Error('This browser supports neither WebGPU nor WebAssembly.');

    for (const [index, target] of targets.entries()) {
      const tracker = createProgressTracker();
      try {
        // Each device needs its own weights, so the space is checked per attempt.
        const block = ignoreLimits ? null : await checkStorage(modelId, target.dtype);
        if (block) throw new LoadBlockedError(block);
        loaded = await loadTarget(modelId, target, (info) => tracker.onProgress(info));
        break;
      } catch (error) {
        // Failing before the weights arrived is a download problem: another device won't help.
        if (!tracker.weightsDone || index === targets.length - 1) throw error;
        console.warn(`[web-slm] ${target.device} failed, trying the next device.`, error);
      }
    }
  }
  if (loaded) post({ type: 'ready', modelId, ...loaded.target });
}

function handleLoad(modelId: string, ignoreLimits: boolean): void {
  loading = (loading ?? Promise.resolve())
    .then(() => load(modelId, ignoreLimits))
    .catch((error: unknown) =>
      post({
        type: 'load-error',
        message: messageOf(error),
        ...(error instanceof LoadBlockedError ? { blocked: error.block } : {}),
      }),
    );
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

type GenerateRequest = Extract<WorkerRequest, { type: 'generate' }>;

/**
 * `enable_thinking` is read by the chat template of Qwen3, which would otherwise think out loud
 * before it answers. Other templates ignore it. Unknown options go to the template, but the types
 * do not list them, so they are only accepted from a variable.
 */
const TEMPLATE_OPTIONS = { add_generation_prompt: true, truncation: true, enable_thinking: false };

const stopper = new InterruptableStoppingCriteria();
const queuedIds = new Set<string>();
const abortedIds = new Set<string>();
let activeId: string | null = null;
let queue: Promise<void> = Promise.resolve();

/** States stay on the CPU between questions, so that they do not take up GPU memory. */
const prefixCache = createPrefixCache<Tensor>({
  read: async (tensor) => (await tensor.ort_tensor.getData()) as KVData,
  create: (type, data, dims) => new Tensor(type as Tensor['type'], data as Tensor['data'], dims),
});

/**
 * Runs the model on a tokenized prompt, continuing after the reused prefix if there is one.
 * `cache` receives the states of the whole run.
 */
async function runModel(
  { tokenizer, model }: LoadedModel,
  prompt: { input_ids: Tensor; attention_mask: Tensor },
  cache: DynamicCache | null,
  maxNewTokens: number,
  onText: (text: string) => void,
  onTokens: (count: number) => void,
): Promise<void> {
  await model.generate({
    ...prompt,
    max_new_tokens: maxNewTokens,
    // Greedy and without a repetition penalty: the penalty also counts prompt tokens, so
    // it steers the model away from copying the supplied facts.
    do_sample: false,
    streamer: new TextStreamer(tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      callback_function: onText,
      token_callback_function: (tokens: bigint[]) => onTokens(tokens.length),
    }),
    stopping_criteria: stopper,
    ...(cache ? { past_key_values: cache } : {}),
  });
}

async function generate(request: GenerateRequest): Promise<void> {
  const { id } = request;
  queuedIds.delete(id);
  if (abortedIds.delete(id)) {
    post({ type: 'complete', id, text: '', aborted: true });
    return;
  }
  if (!loaded) {
    post({ type: 'generate-error', id, message: 'The model is not loaded.' });
    return;
  }

  activeId = id;
  stopper.reset();
  const meter = createTokenMeter();
  let text = '';
  let hasOutput = false;
  const onText = (token: string): void => {
    if (!token) return;
    text += token;
    post({ type: 'token', id, token });
  };
  const onTokens = (count: number): void => {
    hasOutput = true;
    meter.addOutput(count);
  };
  let cache: DynamicCache | null = null;

  try {
    const current = loaded;
    const prompt = current.tokenizer.apply_chat_template(
      [
        { role: 'system', content: request.systemPrompt },
        { role: 'user', content: buildUserPrompt(request.question, request.earlier) },
      ],
      TEMPLATE_OPTIONS,
    ) as { input_ids: Tensor; attention_mask: Tensor };
    const ids = prompt.input_ids.data as BigInt64Array;
    meter.addPrompt(ids.length);

    let reused: ReusedPrefix<Tensor> | null = null;
    if (prefixCache.supported) {
      reused = prefixCache.reuse(ids);
      cache = new DynamicCache(reused?.states);
    }
    try {
      await runModel(current, prompt, cache, request.maxNewTokens, onText, onTokens);
      meter.setCachedPrefix(reused?.length ?? 0);
    } catch (error) {
      if (!cache || hasOutput) throw error;
      console.warn('[web-slm] Generation with a KV cache failed, trying without.', error);
      prefixCache.clear();
      await cache.dispose();
      cache = null;
      await runModel(current, prompt, null, request.maxNewTokens, onText, onTokens);
      meter.setCachedPrefix(0);
    }
    post({
      type: 'complete',
      id,
      text: text.trim(),
      aborted: stopper.interrupted,
      metrics: meter.read(),
    });
    // After the answer is out, since the copy takes a moment.
    if (cache) await prefixCache.store(ids, cache).catch(() => prefixCache.clear());
  } catch (error) {
    prefixCache.clear();
    post({ type: 'generate-error', id, message: messageOf(error) });
  } finally {
    activeId = null;
    await cache?.dispose();
  }
}

// ---------------------------------------------------------------------------
// Embeddings
// ---------------------------------------------------------------------------

interface EmbeddingModel {
  tokenizer: PreTrainedTokenizer;
  model: PreTrainedModel;
}

const embeddingModels = new Map<string, Promise<EmbeddingModel>>();

/** On WASM, where a model this small answers within milliseconds and needs no shaders. */
function loadEmbeddingModel(modelId: string): Promise<EmbeddingModel> {
  const known = embeddingModels.get(modelId);
  if (known) return known;
  const created = Promise.all([
    AutoTokenizer.from_pretrained(modelId),
    AutoModel.from_pretrained(modelId, { device: 'wasm', dtype: 'q8' }),
  ]).then(([tokenizer, model]) => ({ tokenizer, model }));
  embeddingModels.set(modelId, created);
  // The next request tries again.
  created.catch(() => embeddingModels.delete(modelId));
  return created;
}

async function embed({ id, modelId, texts }: Extract<WorkerRequest, { type: 'embed' }>): Promise<void> {
  try {
    const { tokenizer, model } = await loadEmbeddingModel(modelId);
    const inputs = tokenizer([...texts], { padding: true, truncation: true });
    const { last_hidden_state: states } = await model(inputs);
    const pooled = mean_pooling(states, inputs.attention_mask).normalize(2, -1);
    post({ type: 'embeddings', id, vectors: pooled.tolist() as number[][] });
  } catch (error) {
    post({ type: 'embed-error', id, message: messageOf(error) });
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

scope.addEventListener('message', ({ data }: MessageEvent<WorkerRequest>) => {
  switch (data.type) {
    case 'init':
    case 'preload':
      downloadGate.resume();
      handleLoad(data.modelId, data.ignoreLimits ?? false);
      break;
    case 'pause':
      downloadGate.pause();
      void saveDownloads();
      break;
    case 'resume':
      downloadGate.resume();
      break;
    case 'generate':
      queuedIds.add(data.id);
      queue = queue.then(() => generate(data));
      break;
    case 'embed':
      void embed(data);
      break;
    case 'abort':
      if (data.id === activeId) stopper.interrupt();
      else if (queuedIds.has(data.id)) abortedIds.add(data.id);
      break;
    case 'clear-cache':
      clearModelCache().then(
        () => post({ type: 'cache-cleared', id: data.id }),
        (error: unknown) => post({ type: 'cache-cleared', id: data.id, error: messageOf(error) }),
      );
      break;
  }
});
