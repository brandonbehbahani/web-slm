import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerEvent, WorkerRequest } from '../src/types';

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
      cacheKey?: string;
      fetch?: typeof fetch;
      backends: { onnx: { wasm: { numThreads?: number } } };
    },
    /** Cached tokens per run, or null when it was given no cache. */
    runs: [] as (number | null)[],
    stateName: 'past_key_values.0.key',
    failsWithReuse: false,
    failsAlways: false,
    dispose: vi.fn(async () => {}),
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
    AutoTokenizer: {
      from_pretrained: async () => ({
        // One token per character.
        apply_chat_template: (messages: { content: string }[]) => {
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
async function ask(systemPrompt: string, question: string) {
  const id = `${(nextId += 1)}`;
  send({ type: 'generate', id, systemPrompt, question, maxNewTokens: 8 });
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
    expect(fake.state.env.cacheKey).toBe('transformers-cache');
    send({ type: 'pause' });
    const paused = fake.state.env.fetch?.('https://huggingface.co/model.onnx');
    await fake.state.env.fetch?.('https://cdn.jsdelivr.net/runtime.wasm');
    expect(network).toHaveBeenCalledOnce();
    send({ type: 'resume' });
    expect(await (await paused)?.text()).toBe('weights');
  });
});

describe('KV cache', () => {
  const FACTS = 'Hearth is a server.';

  it('continues after the part a prompt shares with the last one', async () => {
    await start();
    await load();
    expect((await ask(FACTS, 'What?')).metrics?.cachedPrefixTokens).toBe(0);
    const second = await ask(FACTS, 'Why?');
    const shared = `${FACTS}\nUsing only the information above, answer this question: Wh`.length;
    expect(second).toMatchObject({ text: 'A server.', aborted: false });
    expect(second.metrics).toMatchObject({ cachedPrefixTokens: shared, promptTokens: shared + 2 });

    expect((await ask('Mavin is a DAO.', 'Why?')).metrics?.cachedPrefixTokens).toBe(0);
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
