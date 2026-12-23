import type { WorkerEvent, WorkerLike } from './types';

export function canShareAcrossTabs(): boolean {
  return (
    typeof BroadcastChannel !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.locks?.request === 'function'
  );
}

/**
 * Stands in for a worker whose code is still being loaded. What the client does in the meantime is
 * repeated on the real one, in order. `load` returns a factory instead of a worker, so that
 * nothing starts if the client has terminated this one by then.
 */
export function createDeferredWorker(load: () => Promise<() => WorkerLike>): WorkerLike {
  let target: WorkerLike | null = null;
  let isTerminated = false;
  let queue: ((worker: WorkerLike) => void)[] = [];
  const listeners: ((event: MessageEvent<WorkerEvent>) => void)[] = [];
  const run = (action: (worker: WorkerLike) => void): void => {
    if (target) action(target);
    else queue.push(action);
  };

  void load().then((create) => {
    if (isTerminated) return;
    try {
      target = create();
    } catch (error) {
      const message = `The model worker could not start: ${error instanceof Error ? error.message : String(error)}`;
      const data: WorkerEvent = { type: 'load-error', message, unavailable: true };
      for (const listener of listeners) listener({ data } as MessageEvent<WorkerEvent>);
      return;
    }
    for (const action of queue) action(target);
    queue = [];
  });

  return {
    postMessage: (message) => run((worker) => worker.postMessage(message)),
    terminate() {
      isTerminated = true;
      target?.terminate();
    },
    addEventListener(type: 'message' | 'error' | 'messageerror', listener: (event: never) => void) {
      if (type === 'message') listeners.push(listener as (typeof listeners)[number]);
      // The overloads of `addEventListener` cannot be forwarded as one signature.
      run((worker) => worker.addEventListener(type as 'message', listener as (typeof listeners)[number]));
    },
  };
}
