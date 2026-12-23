import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRuntimePaths } from '../src/ort';
import { buildUserPrompt } from '../src/prompt';
import type { WorkerEvent, WorkerRequest } from '../src/types';
import { createFakeCaches, createFakeOpfs } from './opfs';

/**
 * Runs the real worker with a stand-in for Transformers.js. Its "model" answers "A server." and
 * returns states the way version 4 does, so the reuse of the KV cache can be followed.
 */
const fake = vi.hoisted(() => {
  class Tensor {
    location = 'cpu';
    constructor(
      readonly type: string,
      readonly data: { length: number },
      readonly dims: number[],
    ) {}
    get ort_tensor() {
      return { getData: async () => this.data };
    }
  }
  class DynamicCache {
    constructor(entries: object = {}) {
      Object.assign(this, entries);
    }
    async dispose() {}
  }
  const state = {
    env: { remoteHost: 'https://huggingface.co/', backends: { onnx: { wasm: {} } } } as {
      remoteHost: string;
      customCache?: { match(url: string): Promise<Response | undefined> };
      useWasmCache?: boolean;
      fetch?: typeof fetch;
      backends: { onnx: { wasm: { numThreads?: number; wasmPaths?: Record<string, string> } } };
    },
    /** Cached tokens per run, or null when it was given no cache. */
    runs: [] as (number | null)[],
    stateName: 'past_key_values.0.key',
    templateOptions: {},
    failsWithReuse: false,
    failsAlways: false,
    dispose: vi.fn(async () => {}),
    embeddingLoads: [] as object[],
  };
  return { Tensor, DynamicCache, state };
});

vi.mock('@huggingface/transformers', () => {
  const { Tensor, DynamicCache, state } = fake;
  type Generate = {
    input_ids: InstanceType<typeof Tensor>;
    past_key_values?: Record<string, InstanceType<typeof Tensor>>;
    streamer: { onText(text: string): void; onTokens(tokens: bigint[]): void };
  };
  return {
    env: state.env,
    Tensor,
    DynamicCache,
    InterruptableStoppingCriteria: class {
      interrupted = false;
      reset() {}
      interrupt() {}
    },
    TextStreamer: class {
      onText: unknown;
      onTokens: unknown;
      constructor(_tokenizer: unknown, options: Record<string, unknown>) {
        this.onText = options.callback_function;
        this.onTokens = options.token_callback_function;
      }
    },
    mean_pooling: (states: object) => states,
    AutoModel: {
      from_pretrained: async (modelId: string, options: object) => {
        state.embeddingLoads.push({ modelId, ...options });
        if (modelId === 'test/broken') throw new Error('not found');
        return async ({ texts }: { texts: string[] }) => ({
          last_hidden_state: { normalize: () => ({ tolist: () => texts.map(({ length }) => [length, 1]) }) },
        });
      },
    },
    AutoTokenizer: {
      from_pretrained: async () => Object.assign((texts: string[]) => ({ texts }), {
        // One token per character.
        apply_chat_template: (messages: { content: string }[], options: object) => {
          state.templateOptions = options;
          const text = messages.map(({ content }) => content).join('\n');
          const data = BigInt64Array.from([...text], (letter) => BigInt(letter.charCodeAt(0)));
          return { input_ids: new Tensor('int64', data, [1, data.length]) };
        },
      }),
    },
    AutoModelForCausalLM: {
      from_pretrained: async () => ({
        forward: async () => {},
        dispose: state.dispose,
        generate: async ({ input_ids, past_key_values: cache, streamer }: Generate) => {
          const cached = cache ? (Object.values(cache)[0]?.dims[2] ?? 0) : null;
          state.runs.push(cached);
          if (state.failsAlways || (state.failsWithReuse && cached)) throw new Error('bad state');
          streamer.onTokens([1n]);
          streamer.onText('A server.');
          const length = input_ids.data.length + 1;
          const states = new Tensor('float32', new Float32Array(length), [1, 1, length, 1]);
          if (cache) cache[state.stateName] = states;
        },
      }),
    },
  };
});

let events: WorkerEvent[];
let send: (message: WorkerRequest) => void;

const last = <T extends WorkerEvent['type']>(type: T) =>
  events.findLast((event) => event.type === type) as Extract<WorkerEvent, { type: T }> | undefined;

async function start(globals: Record<string, unknown> = {}): Promise<void> {
  events = [];
  vi.stubGlobal('self', {
    postMessage: (event: WorkerEvent) => void events.push(event),
    addEventListener: (_type: string, listener: (event: { data: WorkerRequest }) => void) => {
      send = (data) => listener({ data });
    },
  });
  for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
  vi.resetModules();
  await import('../src/worker');
}

async function load(modelId = 'test/model'): Promise<void> {
  const before = events.length;
  send({ type: 'preload', modelId });
  await vi.waitFor(() => expect(events.slice(before).some(({ type }) => type === 'ready')).toBe(true));
}

let nextId = 0;
async function ask(systemPrompt: string, question: string, earlier?: string) {
  const id = `${(nextId += 1)}`;
  send({ type: 'generate', id, systemPrompt, question, maxNewTokens: 8, ...(earlier ? { earlier } : {}) });
  return vi.waitFor(() => {
    const event = events.find(
      (found) => 'id' in found && found.id === id && found.type !== 'token',
    );
    if (!event) throw new Error('No answer yet');
    return event as Extract<WorkerEvent, { type: 'complete' }>;
  });
}

beforeEach(() => {
  Object.assign(fake.state, {
    runs: [],
    stateName: 'past_key_values.0.key',
    failsWithReuse: false,
    failsAlways: false,
  });
  fake.state.dispose.mockClear();
  fake.state.env.backends.onnx.wasm = {};
});
afterEach(() => vi.unstubAllGlobals());

describe('WASM threads', () => {
  it.each([
    ['uses up to four when isolated', { crossOriginIsolated: true }, 16, 4],
    ['uses no more than there are cores', { crossOriginIsolated: true }, 2, 2],
    ['uses one without isolation', { crossOriginIsolated: false }, 16, 1],
    ['uses one without SharedArrayBuffer', { crossOriginIsolated: true, SharedArrayBuffer: undefined }, 16, 1],
  ])('%s', async (_name, globals, hardwareConcurrency, expected) => {
    await start({ ...globals, navigator: { hardwareConcurrency } });
    expect(fake.state.env.backends.onnx.wasm.numThreads).toBe(expected);
  });
});

describe('downloads', () => {
  it('go through the gate that pausing closes, but only for model files', async () => {
    const network = vi.fn(async () => new Response('weights'));
    await start({ fetch: network });
    send({ type: 'pause' });
    const paused = fake.state.env.fetch?.('https://huggingface.co/model.onnx');
    await fake.state.env.fetch?.('https://example.com/runtime.wasm');
    expect(network).toHaveBeenCalledOnce();
    send({ type: 'resume' });
    expect(await (await paused)?.text()).toBe('weights');
  });
});

describe('storage', () => {
  const WEIGHTS = 'https://huggingface.co/acme/tiny/resolve/main/onnx/model_q4.onnx';

  it('keeps weights in OPFS and serves them from there', async () => {
    const opfs = createFakeOpfs();
    const network = vi.fn(
      async () => new Response('weights', { headers: { 'content-length': '7', etag: '"v1"' } }),
    );
    await start({
      fetch: network,
      caches: createFakeCaches(),
      navigator: { storage: { getDirectory: opfs.getDirectory } },
    });
    const { env } = fake.state;
    expect(await env.customCache?.match(WEIGHTS)).toBeUndefined();
    const response = await env.fetch?.(WEIGHTS);
    // Pausing also writes down how much has arrived.
    send({ type: 'pause' });
    send({ type: 'resume' });
    expect(await response?.text()).toBe('weights');
    expect([...opfs.files.keys()]).toEqual([encodeURIComponent(WEIGHTS)]);
    expect(await (await env.customCache?.match(WEIGHTS))?.text()).toBe('weights');
    expect(network).toHaveBeenCalledOnce();
  });

  it('leaves requests for the size of a file alone', async () => {
    const opfs = createFakeOpfs();
    const network = vi.fn(async () => new Response('w', { status: 206 }));
    await start({ fetch: network, navigator: { storage: { getDirectory: opfs.getDirectory } } });
    const init = { headers: { Range: 'bytes=0-0' } };
    expect((await fake.state.env.fetch?.(WEIGHTS, init))?.status).toBe(206);
    expect(network).toHaveBeenCalledWith(WEIGHTS, init);
    expect(opfs.files.size).toBe(0);
  });
});

describe('ONNX Runtime files', () => {
  const CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.0.0/dist/ort-wasm-simd-threaded';

  it.each([
    ['asyncify', `${CDN}.asyncify`, /ort-wasm-simd-threaded\.asyncify\.(mjs|wasm)/],
    ['the variant for older Safari', CDN, /ort-wasm-simd-threaded\.(mjs|wasm)/],
  ])('come from this site: %s', async (_name, prefix, expected) => {
    fake.state.env.backends.onnx.wasm = {
      wasmPaths: { mjs: `${prefix}.mjs`, wasm: `${prefix}.wasm` },
    };
    await start();
    const { wasmPaths } = fake.state.env.backends.onnx.wasm;
    for (const path of [wasmPaths?.mjs, wasmPaths?.wasm]) {
      expect(path).toMatch(expected);
      expect(path).not.toContain('://');
    }
    // Otherwise Transformers.js would store a second copy next to the models.
    expect(fake.state.env.useWasmCache).toBe(false);
  });

  it('default to asyncify when nothing is set', () => {
    expect(getRuntimePaths(undefined).wasm).toContain('asyncify');
    expect(getRuntimePaths('/somewhere/').mjs).toContain('asyncify');
  });
});

it('asks models that can think to answer right away', async () => {
  await start();
  await load();
  await ask('Hearth is a server.', 'What?');
  expect(fake.state.templateOptions).toMatchObject({ enable_thinking: false });
});

describe('KV cache', () => {
  const FACTS = 'Hearth is a server.';

  it('continues after the part a prompt shares with the last one', async () => {
    await start();
    await load();
    expect((await ask(FACTS, 'What?')).metrics?.cachedPrefixTokens).toBe(0);
    const second = await ask(FACTS, 'Why?');
    const before = buildUserPrompt('Wh').indexOf('\nWh') + '\nWh'.length;
    const shared = `${FACTS}\n`.length + before;
    const total = `${FACTS}\n${buildUserPrompt('Why?')}`.length;
    expect(second).toMatchObject({ text: 'A server.', aborted: false });
    expect(second.metrics).toMatchObject({ cachedPrefixTokens: shared, promptTokens: total });

    expect((await ask('Mavin is a DAO.', 'Why?')).metrics?.cachedPrefixTokens).toBe(0);
  });

  it('still covers the facts when a follow-up brings its earlier question', async () => {
    await start();
    await load();
    await ask(FACTS, 'What?');
    const { metrics } = await ask(FACTS, 'Why?', 'What?');
    expect(metrics?.cachedPrefixTokens).toBeGreaterThanOrEqual(`${FACTS}\n`.length);
  });

  it('is dropped with the model', async () => {
    await start();
    await load();
    await ask(FACTS, 'What?');
    await load('test/other');
    expect(fake.state.dispose).toHaveBeenCalledOnce();
    expect((await ask(FACTS, 'What?')).metrics?.cachedPrefixTokens).toBe(0);
  });

  it('answers without it when the model rejects the states', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await start();
    await load();
    await ask(FACTS, 'What?');
    fake.state.failsWithReuse = true;
    const answer = await ask(FACTS, 'Why?');
    expect(answer).toMatchObject({ type: 'complete', metrics: { cachedPrefixTokens: 0 } });
    expect(fake.state.runs).toEqual([0, expect.any(Number), null]);
    expect(last('generate-error')).toBeUndefined();
    warn.mockRestore();
  });

  it('is forgotten after an error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await start();
    await load();
    await ask(FACTS, 'What?');
    fake.state.failsAlways = true;
    expect((await ask(FACTS, 'What?')).type).toBe('generate-error');
    fake.state.failsAlways = false;
    expect((await ask(FACTS, 'What?')).metrics?.cachedPrefixTokens).toBe(0);
    warn.mockRestore();
  });

  it('is not used for models whose states cannot be cut', async () => {
    fake.state.stateName = 'past_conv.0';
    await start();
    await load();
    await ask(FACTS, 'What?');
    await ask(FACTS, 'What?');
    expect(fake.state.runs).toEqual([0, null]);
  });
});

describe('embeddings', () => {
  it('are one vector per text, from a model that is loaded once', async () => {
    fake.state.embeddingLoads = [];
    await start();
    send({ type: 'embed', id: 'a', modelId: 'test/embed', texts: ['one', 'three'] });
    send({ type: 'embed', id: 'b', modelId: 'test/embed', texts: ['two'] });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events).toEqual([
      { type: 'embeddings', id: 'a', vectors: [[3, 1], [5, 1]] },
      { type: 'embeddings', id: 'b', vectors: [[3, 1]] },
    ]);
    // `q8` is `model_quantized.onnx`.
    expect(fake.state.embeddingLoads).toEqual([{ modelId: 'test/embed', device: 'wasm', dtype: 'q8' }]);
  });

  it('report a model that cannot be loaded', async () => {
    await start();
    send({ type: 'embed', id: 'a', modelId: 'test/broken', texts: ['one'] });
    await vi.waitFor(() => expect(last('embed-error')).toMatchObject({ id: 'a', message: 'not found' }));
  });
});
