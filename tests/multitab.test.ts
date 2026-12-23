import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebSLM } from '../src/client';
import { canShareAcrossTabs } from '../src/multitab';
import type { WebSLMConfig, WorkerEvent, WorkerLike, WorkerRequest } from '../src/types';

const QUESTION = 'Tell me about Hearth';
const TEXT = 'Hearth is a server.';

// -- Browser stand-ins --------------------------------------------------------

type Callback = (lock: object | null) => unknown;
interface Waiting {
  callback: Callback;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/** Web Locks: exclusive locks with `ifAvailable`, `steal` and `signal`. */
class FakeLocks {
  private readonly held = new Map<string, Waiting>();
  private readonly queues = new Map<string, Waiting[]>();

  request(name: string, options: LockOptions, callback: Callback): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const waiting = { callback, resolve, reject };
      const { signal } = options;
      if (signal?.aborted) return reject(signal.reason);
      if (options.steal) {
        const victim = this.held.get(name);
        this.grant(name, waiting);
        victim?.reject(new DOMException('stolen', 'AbortError'));
        return;
      }
      if (!this.held.has(name)) return this.grant(name, waiting);
      if (options.ifAvailable) return void queueMicrotask(async () => resolve(await callback(null)));
      const queue = this.queues.get(name) ?? [];
      this.queues.set(name, queue);
      queue.push(waiting);
      signal?.addEventListener('abort', () => {
        const index = queue.indexOf(waiting);
        if (index < 0) return;
        queue.splice(index, 1);
        reject(signal.reason);
      });
    });
  }

  private grant(name: string, waiting: Waiting): void {
    this.held.set(name, waiting);
    queueMicrotask(async () => {
      const result = await waiting.callback({ name });
      if (this.held.get(name) !== waiting) return;
      waiting.resolve(result);
      this.held.delete(name);
      const next = this.queues.get(name)?.shift();
      if (next) this.grant(name, next);
    });
  }
}

/** Channels that belong to a suspended tab neither send nor receive. */
class FakeChannel {
  static readonly open = new Set<FakeChannel>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  suspended = false;
  constructor(readonly name: string) {
    FakeChannel.open.add(this);
  }
  postMessage(message: unknown): void {
    if (this.suspended) return;
    const data = structuredClone(message);
    for (const other of FakeChannel.open) {
      if (other === this || other.name !== this.name) continue;
      queueMicrotask(() => {
        if (FakeChannel.open.has(other) && !other.suspended) other.onmessage?.({ data });
      });
    }
  }
  close(): void {
    FakeChannel.open.delete(this);
  }
}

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
  emit(data: WorkerEvent, type = 'message'): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener((type === 'message' ? { data } : { message: 'crash', preventDefault() {} }) as never);
    }
  }
  ready(): void {
    this.emit({ type: 'ready', modelId: 'm', device: 'wasm', dtype: 'q4' });
  }
  all<T extends WorkerRequest['type']>(type: T) {
    return this.sent.filter((message) => message.type === type) as Extract<
      WorkerRequest,
      { type: T }
    >[];
  }
}

// -- Helpers ------------------------------------------------------------------

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
};

function openTab(config: WebSLMConfig = {}) {
  const workers: MockWorker[] = [];
  const known = new Set(FakeChannel.open);
  const client = createWebSLM({
    shareAcrossTabs: true,
    workerFactory: () => {
      const worker = new MockWorker();
      workers.push(worker);
      return worker;
    },
    ...config,
  });
  /** Failures are checked through the state. */
  const load = async (): Promise<void> => {
    client.preload().catch(() => {});
    await settle();
  };
  return {
    client,
    workers,
    load,
    status: () => client.getStatus(),
    channel: () => [...FakeChannel.open].find((channel) => !known.has(channel)),
    get worker(): MockWorker {
      const worker = workers.at(-1);
      if (!worker) throw new Error('This tab has no worker');
      return worker;
    },
  };
}

async function openLeaderAndFollower() {
  const leader = openTab();
  void leader.load();
  await settle();
  leader.worker.ready();
  const follower = openTab();
  void follower.load();
  await settle();
  return { leader, follower };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { locks: new FakeLocks() });
  vi.stubGlobal('BroadcastChannel', FakeChannel);
});
afterEach(() => {
  FakeChannel.open.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// -- Tests --------------------------------------------------------------------

describe('election', () => {
  it('makes the first tab the leader and lets the second one follow without a worker', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    expect(leader.status()).toMatchObject({ status: 'ready', tabRole: 'leader' });
    expect(follower.status()).toMatchObject({
      status: 'ready',
      tabRole: 'follower',
      device: 'wasm',
      dtype: 'q4',
      tier: 'local-model',
    });
    expect(follower.workers).toHaveLength(0);
    expect(leader.worker.all('preload')).toHaveLength(1);
  });

  it('lets a follower join a load in progress', async () => {
    const leader = openTab();
    void leader.load();
    await settle();
    const follower = openTab();
    void follower.load();
    await settle();
    const progress = { file: 'onnx/model_q4.onnx', loaded: 1, total: 2, percent: 50 };
    leader.worker.emit({ type: 'progress', progress });
    await settle();
    expect(follower.status()).toMatchObject({ status: 'downloading', progress });
    leader.worker.ready();
    await settle();
    expect(follower.status().status).toBe('ready');
    expect(leader.worker.all('preload')).toHaveLength(1);
  });

  it('keeps tabs with different models apart', async () => {
    const first = openTab({ modelId: 'a/one' });
    const second = openTab({ modelId: 'b/two' });
    void first.load();
    void second.load();
    await settle();
    expect([first.status().tabRole, second.status().tabRole]).toEqual(['leader', 'leader']);
  });

  it('does not let a follower pause the download of the others', async () => {
    const leader = openTab();
    void leader.load();
    const follower = openTab();
    await settle();
    void follower.load();
    await settle();
    follower.client.pausePreload();
    await settle();
    expect(leader.worker.all('pause')).toHaveLength(0);
    leader.client.pausePreload();
    expect(leader.worker.all('pause')).toHaveLength(1);
  });

  it('tells followers that loading failed', async () => {
    const leader = openTab();
    void leader.load();
    await settle();
    const follower = openTab();
    const loading = follower.client.preload();
    const failed = expect(loading).rejects.toThrow('offline');
    await settle();
    leader.worker.emit({ type: 'load-error', message: 'offline' });
    await settle();
    await failed;
    expect(follower.status()).toMatchObject({ status: 'error', error: 'offline' });
  });
});

describe('delegation', () => {
  it('streams an answer with its metrics to the follower only', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    const onToken = vi.fn();
    const onPreview = vi.fn();
    const answer = follower.client.ask(QUESTION, { onToken, onPreview });
    await settle();
    const request = leader.worker.all('generate')[0];
    if (!request) throw new Error('The leader got no request');
    expect(request.question).toBe(QUESTION);
    vi.advanceTimersByTime(400);
    expect(onPreview).toHaveBeenCalledOnce();

    const { id } = request;
    const metrics = { promptTokens: 9, outputTokens: 4, ttftMs: 5, tokensPerSecond: 6, cachedPrefixTokens: 7 };
    leader.worker.emit({ type: 'token', id, token: 'Hearth ' });
    leader.worker.emit({ type: 'token', id, token: 'is a server.' });
    leader.worker.emit({ type: 'complete', id, text: TEXT, aborted: false, metrics });
    await settle();
    expect(await answer).toMatchObject({ text: TEXT, source: 'slm', device: 'wasm', metrics });
    expect(onToken.mock.calls.map(([token]) => token)).toEqual(['Hearth ', 'is a server.']);
    expect(leader.status().status).toBe('ready');
  });

  it('keeps answers of both tabs apart, although both count from 1', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    const own = leader.client.ask(QUESTION);
    const delegated = follower.client.ask(QUESTION);
    await settle();
    const [first, second] = leader.worker.all('generate');
    expect(first?.id).not.toBe(second?.id);
    leader.worker.emit({ type: 'complete', id: second?.id ?? '', text: 'A server.', aborted: false });
    leader.worker.emit({ type: 'complete', id: first?.id ?? '', text: TEXT, aborted: false });
    await settle();
    expect((await own).text).toBe(TEXT);
    expect((await delegated).text).toBe('A server.');
  });

  it('checks delegated answers against the facts too', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    const answer = follower.client.ask(QUESTION);
    await settle();
    const id = leader.worker.all('generate')[0]?.id ?? '';
    leader.worker.emit({ type: 'complete', id, text: 'It has 9000 users.', aborted: false });
    await settle();
    expect(await answer).toMatchObject({ source: 'instant-knowledge' });
  });

  it('passes an abort on to the worker', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    const answer = follower.client.ask(QUESTION);
    await settle();
    follower.client.abort();
    await settle();
    expect((await answer).aborted).toBe(true);
    expect(leader.worker.all('abort')).toEqual([
      { type: 'abort', id: leader.worker.all('generate')[0]?.id },
    ]);
  });

  it('stops working for a follower that closes', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    void follower.client.ask(QUESTION);
    await settle();
    // Closing the page: no goodbye, but the browser releases its locks.
    follower.client.destroy();
    await settle();
    expect(leader.worker.all('abort').length).toBeGreaterThan(0);
  });

  it('clears the cache through the leader', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    const cleared = follower.client.clearCache();
    await settle();
    const id = leader.worker.all('clear-cache')[0]?.id ?? '';
    leader.worker.emit({ type: 'cache-cleared', id });
    await settle();
    await cleared;
  });
});

describe('failover', () => {
  it('promotes a follower when the leader closes, and answers its open question', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    const answer = follower.client.ask(QUESTION);
    await settle();
    leader.client.destroy();
    await settle();
    expect(leader.worker.terminated).toBe(true);
    expect(await answer).toMatchObject({
      source: 'instant-knowledge',
      fallbackReason: 'The tab that was running the model is gone.',
    });
    expect(follower.status()).toMatchObject({
      status: 'loading',
      tabRole: 'leader',
      device: 'fallback',
    });
    expect(follower.worker.all('preload')).toHaveLength(1);
    follower.worker.ready();
    expect(follower.status()).toMatchObject({ status: 'ready', device: 'wasm' });
  });

  it('moves the remaining followers to the new leader', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    const third = openTab();
    void third.load();
    await settle();
    leader.client.destroy();
    await settle();
    expect([follower.status().tabRole, third.status().tabRole]).toEqual(['leader', 'follower']);
    expect(third.status().status).toBe('loading');
    follower.worker.ready();
    await settle();
    expect(third.status().status).toBe('ready');
    expect(third.workers).toHaveLength(0);
  });

  it('takes over from a leader that stops responding, which then follows', async () => {
    const leader = openTab();
    void leader.load();
    await settle();
    leader.worker.ready();
    const channel = leader.channel();
    const follower = openTab();
    void follower.load();
    await settle();
    // As long as pings are answered, nothing happens.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(follower.status().tabRole).toBe('follower');

    if (!channel) throw new Error('No channel');
    channel.suspended = true;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(follower.status().tabRole).toBe('leader');
    follower.worker.ready();

    channel.suspended = false;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(leader.status()).toMatchObject({ status: 'ready', tabRole: 'follower' });
    expect(leader.workers[0]?.terminated).toBe(true);
    expect(follower.status().tabRole).toBe('leader');
  });

  it('gives the model to the next tab when the worker crashes', async () => {
    const { leader, follower } = await openLeaderAndFollower();
    leader.worker.emit({ type: 'loading' }, 'error');
    await settle();
    expect(leader.status()).toMatchObject({ status: 'error', error: expect.stringContaining('crash') });
    expect(follower.status().tabRole).toBe('leader');
  });
});

describe('standalone', () => {
  it.each([
    ['BroadcastChannel', () => vi.stubGlobal('BroadcastChannel', undefined)],
    ['Web Locks', () => vi.stubGlobal('navigator', {})],
  ])('runs its own worker without %s', async (_name, remove) => {
    remove();
    expect(canShareAcrossTabs()).toBe(false);
    const tabs = [openTab(), openTab()];
    for (const tab of tabs) {
      void tab.load();
      await settle();
      tab.worker.ready();
      expect(tab.status()).toMatchObject({ status: 'ready', tabRole: 'standalone' });
    }
  });

  it('runs its own worker when locks are refused', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const request = () => Promise.reject(new DOMException('denied', 'SecurityError'));
    vi.stubGlobal('navigator', { locks: { request } });
    const tab = openTab();
    void tab.load();
    await settle();
    tab.worker.ready();
    expect(tab.status()).toMatchObject({ status: 'ready', tabRole: 'standalone' });
    warn.mockRestore();
  });

  it('can be chosen with shareAcrossTabs: false', async () => {
    const first = openTab({ shareAcrossTabs: false });
    const second = openTab({ shareAcrossTabs: false });
    void first.load();
    void second.load();
    await settle();
    expect(first.workers).toHaveLength(1);
    expect(second.workers).toHaveLength(1);
  });

  it('reports a worker that cannot start as final', async () => {
    const tab = openTab({
      workerFactory: () => {
        throw new Error('blocked by CSP');
      },
    });
    const loading = tab.client.preload();
    const failed = expect(loading).rejects.toThrow('blocked by CSP');
    await settle();
    await failed;
    expect(tab.status().status).toBe('fallback-only');
  });
});
