import type { TabRole, WorkerEvent, WorkerLike, WorkerRequest } from './types';

/**
 * Lets the tabs of one origin share a single model. The tab that holds a Web Lock is the leader
 * and runs the real worker; the others send it their requests over a `BroadcastChannel`. The
 * browser releases the lock when the leader closes or crashes, and the next tab in line takes
 * over, loading the weights from the Cache API.
 *
 * A `SharedWorker` would be simpler, but it has no WebGPU in several browsers and is missing in
 * Chrome on Android. A leader tab keeps the dedicated worker, and with it WebGPU, everywhere.
 *
 * To the client this is an ordinary worker that also reports the tab's role.
 */

const PROTOCOL = 'web-slm/1';
const PING_INTERVAL_MS = 3_000;
/** A closed leader is noticed at once through its lock. This is for one that hangs. */
const MAX_MISSED_PINGS = 3;

type Message =
  /** Announces a leader, and answers a ping. A later `term` wins over an earlier one. */
  | { kind: 'leader'; from: string; term: number }
  | { kind: 'ping'; from: string }
  | { kind: 'request'; from: string; to: string; request: WorkerRequest }
  /** `to` is null for loading events, which concern every tab. */
  | { kind: 'event'; from: string; term: number; to: string | null; event: WorkerEvent };

type PreloadRequest = Extract<WorkerRequest, { type: 'preload' | 'init' }>;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function canShareAcrossTabs(): boolean {
  return (
    typeof BroadcastChannel !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.locks?.request === 'function'
  );
}

/** Follower ids are prefixed on the way to the worker, since every client counts from 1. */
const scopeId = (tab: string, id: string): string => `${tab}/${id}`;

/** Runs the worker in the leader and routes its events to the tab that asked. */
function createHost(
  worker: WorkerLike,
  emit: (event: WorkerEvent) => void,
  send: (to: string | null, event: WorkerEvent) => void,
) {
  let load: 'none' | 'loading' | 'ready' = 'none';
  let ready: WorkerEvent | null = null;
  /** Unfinished generations of followers, by scoped id. */
  const active = new Set<string>();

  worker.addEventListener('message', ({ data: event }) => {
    if (!('id' in event)) {
      if (event.type === 'ready') {
        load = 'ready';
        ready = event;
      } else if (event.type === 'load-error') {
        load = 'none';
      }
      emit(event);
      send(null, event);
      return;
    }
    if (event.type === 'complete' || event.type === 'generate-error') active.delete(event.id);
    const separator = event.id.indexOf('/');
    if (separator < 0) emit(event);
    else send(event.id.slice(0, separator), { ...event, id: event.id.slice(separator + 1) });
  });

  return {
    worker,
    fromThisTab(request: WorkerRequest): void {
      if (request.type === 'preload' || request.type === 'init') load = 'loading';
      worker.postMessage(request);
    },
    fromFollower(tab: string, request: WorkerRequest): void {
      switch (request.type) {
        case 'init':
        case 'preload':
          if (ready && load === 'ready') send(tab, ready);
          // Joins the load in progress, and continues it if it was paused.
          else if (load === 'loading') worker.postMessage({ type: 'resume' });
          else {
            load = 'loading';
            worker.postMessage(request);
          }
          break;
        case 'resume':
          worker.postMessage(request);
          break;
        // Other tabs are waiting for the same download.
        case 'pause':
          break;
        case 'generate':
        case 'abort':
        case 'clear-cache': {
          const id = scopeId(tab, request.id);
          if (request.type === 'generate') active.add(id);
          worker.postMessage({ ...request, id });
          break;
        }
      }
    },
    abortAll(tab: string): void {
      for (const id of active) {
        if (id.startsWith(`${tab}/`)) worker.postMessage({ type: 'abort', id });
      }
    },
  };
}

/**
 * `modelId` separates tabs that use different models. `createWorker` is only called in the tab
 * that becomes the leader.
 */
export function createTabSharedWorker(modelId: string, createWorker: () => WorkerLike): WorkerLike {
  const { locks } = navigator;
  const self = crypto.randomUUID();
  const name = `${PROTOCOL}:${modelId}`;
  const aliveLock = (tab: string): string => `${name}:${tab}`;
  const channel = new BroadcastChannel(name);
  const listeners = new Map<string, Set<(event: never) => void>>();
  const lifetime = new AbortController();

  let role: TabRole | null = null;
  let host: ReturnType<typeof createHost> | null = null;
  /** The leader that this tab follows. */
  let leader: string | null = null;
  let term = 0;
  let releaseLeadership: (() => void) | null = null;
  let isQueued = false;
  let pings: ReturnType<typeof setInterval> | undefined;
  let missedPings = 0;
  /** Requests made before it was clear who answers them. */
  let outbox: WorkerRequest[] = [];
  /** Repeated when another tab takes over. */
  let lastPreload: PreloadRequest | null = null;
  const unanswered = new Map<string, 'generate' | 'clear-cache'>();
  let followers = new Map<string, AbortController>();

  const isClosed = (): boolean => lifetime.signal.aborted;

  function dispatch(type: string, event: unknown): void {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event as never);
  }

  function emit(event: WorkerEvent): void {
    if (isClosed()) return;
    if ('id' in event && event.type !== 'token') unanswered.delete(event.id);
    dispatch('message', { data: event });
  }

  function send(message: Message): void {
    if (!isClosed()) channel.postMessage(message);
  }

  function setRole(next: TabRole): void {
    role = next;
    emit({ type: 'tab-role', role: next });
  }

  /** The leader is gone and with it everything it was working on. */
  function loseLeader(): void {
    const message = 'The tab that was running the model is gone.';
    for (const [id, type] of [...unanswered]) {
      emit(
        type === 'generate'
          ? { type: 'generate-error', id, message }
          : { type: 'cache-cleared', id, error: message },
      );
    }
    outbox = lastPreload ? [lastPreload] : [];
    if (lastPreload) emit({ type: 'loading' });
  }

  function flushOutbox(): void {
    const requests = outbox;
    outbox = [];
    for (const request of requests) deliver(request);
  }

  function deliver(request: WorkerRequest): void {
    if (host) host.fromThisTab(request);
    else if (leader) send({ kind: 'request', from: self, to: leader, request });
    else outbox.push(request);
  }

  // -- Leading ----------------------------------------------------------------

  /** Also used without any sharing, when locks turn out not to work. */
  function runWorker(as: 'leader' | 'standalone'): void {
    clearInterval(pings);
    if (leader) loseLeader();
    leader = null;
    let worker: WorkerLike;
    try {
      worker = createWorker();
    } catch (error) {
      const message = `The model worker could not start: ${messageOf(error)}`;
      emit({ type: 'load-error', message, unavailable: true });
      return;
    }
    const shares = as === 'leader';
    const created = createHost(worker, emit, (to, event) => {
      if (shares) send({ kind: 'event', from: self, term, to, event });
    });
    host = created;
    for (const type of ['error', 'messageerror'] as const) {
      worker.addEventListener(type, (event) => {
        if (host === created) dispatch(type, event);
      });
    }
    setRole(as);
    if (shares) send({ kind: 'leader', from: self, term });
    flushOutbox();
  }

  function lead(): Promise<void> {
    term = Math.max(Date.now(), term + 1);
    const held = new Promise<void>((resolve) => {
      releaseLeadership = resolve;
    });
    runWorker('leader');
    return held;
  }

  /** Another tab took the lock because this one did not answer, for example while suspended. */
  function stepDown(): void {
    host?.worker.terminate();
    host = null;
    for (const controller of followers.values()) controller.abort();
    followers = new Map();
    loseLeader();
    follow();
  }

  /** Stops answering a tab that has closed. Its lock can be taken as soon as it is gone. */
  function watchFollower(tab: string): void {
    if (followers.has(tab)) return;
    const controller = new AbortController();
    followers.set(tab, controller);
    locks
      .request(aliveLock(tab), { signal: controller.signal }, () => {
        followers.delete(tab);
        host?.abortAll(tab);
      })
      .catch(() => {});
  }

  // -- Following --------------------------------------------------------------

  function follow(): void {
    leader = null;
    setRole('follower');
    missedPings = 0;
    clearInterval(pings);
    // Counts pings and not time: a tab that was asleep must not mistake that for silence.
    pings = setInterval(() => {
      missedPings += 1;
      if (missedPings > MAX_MISSED_PINGS) {
        missedPings = 0;
        elect({ steal: true });
      } else {
        send({ kind: 'ping', from: self });
      }
    }, PING_INTERVAL_MS);
    send({ kind: 'ping', from: self });
    if (!isQueued) {
      isQueued = true;
      elect({ signal: lifetime.signal });
    }
  }

  function hearLeader(from: string, itsTerm: number): boolean {
    // A leader that was replaced while it slept may still have something to say.
    if (role !== 'follower' || itsTerm < term) return false;
    missedPings = 0;
    if (from !== leader) {
      if (leader) loseLeader();
      leader = from;
      term = itsTerm;
      flushOutbox();
    }
    return true;
  }

  // -- Election ---------------------------------------------------------------

  function elect(options: LockOptions): void {
    locks
      .request(name, options, (lock) => {
        if (options.signal) isQueued = false;
        if (isClosed()) return;
        if (lock) return lead();
        follow();
        return;
      })
      .catch((error: unknown) => {
        if (isClosed()) return;
        if (role === 'leader') stepDown();
        else if (role === null) {
          console.warn('[web-slm] Tabs cannot share the model here.', error);
          runWorker('standalone');
        }
      });
  }

  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if (isClosed()) return;
    switch (data.kind) {
      case 'leader':
        hearLeader(data.from, data.term);
        break;
      case 'ping':
        if (role === 'leader') send({ kind: 'leader', from: self, term });
        break;
      case 'request':
        if (!host || data.to !== self) break;
        watchFollower(data.from);
        host.fromFollower(data.from, data.request);
        break;
      case 'event':
        if (hearLeader(data.from, data.term) && (data.to === null || data.to === self)) {
          emit(data.event);
        }
        break;
    }
  };

  // Held for as long as this tab is there, so that a leader can tell when it is gone.
  locks
    .request(
      aliveLock(self),
      { signal: lifetime.signal },
      () => new Promise<void>((resolve) => lifetime.signal.addEventListener('abort', () => resolve())),
    )
    .catch(() => {});
  elect({ ifAvailable: true });

  return {
    postMessage(request) {
      if (request.type === 'preload' || request.type === 'init') lastPreload = request;
      if (request.type === 'generate' || request.type === 'clear-cache') {
        unanswered.set(request.id, request.type);
      }
      deliver(request);
    },
    terminate() {
      if (isClosed()) return;
      lifetime.abort();
      clearInterval(pings);
      channel.close();
      for (const controller of followers.values()) controller.abort();
      host?.worker.terminate();
      host = null;
      listeners.clear();
      releaseLeadership?.();
    },
    addEventListener(type: string, listener: (event: never) => void) {
      const known = listeners.get(type) ?? new Set();
      listeners.set(type, known.add(listener));
    },
  };
}
