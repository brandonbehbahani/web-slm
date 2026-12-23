/// <reference lib="webworker" />
import {
  env,
  InterruptableStoppingCriteria,
  pipeline,
  TextStreamer,
  type ProgressInfo,
  type TextGenerationPipeline,
} from '@huggingface/transformers';
import { checkStorage, clearModelCache } from './cache';
import { detectCapabilities, planLoadTargets, type LoadTarget } from './device';
import { createTokenMeter } from './metrics';
import type { LoadBlock, WorkerEvent, WorkerRequest } from './types';
import { yieldToMessages } from './yield';

/**
 * Dedicated worker that owns the model. The page only exchanges the messages in
 * `WorkerRequest` / `WorkerEvent` with it, so inference never blocks the UI thread.
 */

env.allowLocalModels = false;
env.useBrowserCache = true;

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
 * Bytes already received stay in memory and resuming continues where it stopped.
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

const originalFetch = scope.fetch.bind(scope);
scope.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith(env.remoteHost)) return originalFetch(input, init);

  await downloadGate.opened;
  const response = await originalFetch(input, init);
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
const isWeights = (file: string): boolean => /\.onnx(_data(_\d+)?)?$/.test(file);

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
      if (isWeights(name)) {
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
        if (isWeights(info.file)) pendingWeights.add(info.file);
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
  generator: TextGenerationPipeline;
}

let loaded: LoadedModel | null = null;
let loading: Promise<void> | null = null;

/** `pipeline` is overloaded per task, which TypeScript cannot resolve in reasonable time. */
const createGenerator = pipeline as unknown as (
  task: 'text-generation',
  modelId: string,
  options: LoadTarget & { progress_callback: (info: ProgressInfo) => void },
) => Promise<TextGenerationPipeline>;

/**
 * WASM inference resolves through microtasks only, so an `abort` message would wait
 * until generation is over. Yielding a macrotask before each step lets it through.
 */
function yieldBetweenSteps(generator: TextGenerationPipeline): void {
  const model = generator.model as unknown as {
    forward: (inputs: unknown) => Promise<unknown>;
  };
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
  const generator = await createGenerator('text-generation', modelId, {
    ...target,
    progress_callback: onProgress,
  });
  if (target.device === 'wasm') {
    yieldBetweenSteps(generator);
  } else {
    try {
      // Compiles the shaders now and proves that this GPU can really run the model.
      await generator([{ role: 'user', content: 'Hi' }], { max_new_tokens: 1 });
    } catch (error) {
      await generator.dispose();
      throw error;
    }
  }
  return { modelId, target, generator };
}

/** Refusing to download is not a failure of the device, so the page is told the difference. */
class LoadBlockedError extends Error {
  constructor(readonly block: LoadBlock) {
    super(block.message);
  }
}

async function load(modelId: string, ignoreLimits: boolean): Promise<void> {
  if (loaded && loaded.modelId !== modelId) {
    await loaded.generator.dispose();
    loaded = null;
  }
  if (!loaded) {
    const targets = planLoadTargets(await detectCapabilities());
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

const stopper = new InterruptableStoppingCriteria();
const queuedIds = new Set<string>();
const abortedIds = new Set<string>();
let activeId: string | null = null;
let queue: Promise<void> = Promise.resolve();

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
  try {
    const { generator } = loaded;
    let text = '';
    const meter = createTokenMeter();
    const streamer = new TextStreamer(generator.tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      callback_function: (token: string) => {
        if (!token) return;
        text += token;
        post({ type: 'token', id, token });
      },
      token_callback_function: (tokens: bigint[]) => meter.addOutput(tokens.length),
    });
    // The first call carries the prompt, which `skip_prompt` hides from the callbacks.
    const put = streamer.put.bind(streamer);
    streamer.put = (value) => {
      meter.addPrompt(value[0]?.length ?? 0);
      streamer.put = put;
      put(value);
    };
    const options = {
      max_new_tokens: request.maxNewTokens,
      // Greedy and without a repetition penalty: the penalty also counts prompt tokens, so
      // it steers the model away from copying the supplied facts.
      do_sample: false,
      streamer,
      stopping_criteria: stopper,
    };
    await generator(
      [
        { role: 'system', content: request.systemPrompt },
        {
          role: 'user',
          content: `Using only the information above, answer this question: ${request.question}`,
        },
      ],
      options as Parameters<TextGenerationPipeline>[1],
    );
    post({
      type: 'complete',
      id,
      text: text.trim(),
      aborted: stopper.interrupted,
      metrics: meter.read(),
    });
  } catch (error) {
    post({ type: 'generate-error', id, message: messageOf(error) });
  } finally {
    activeId = null;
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
      break;
    case 'resume':
      downloadGate.resume();
      break;
    case 'generate':
      queuedIds.add(data.id);
      queue = queue.then(() => generate(data));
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
