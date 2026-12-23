import { describe, expect, it, vi } from 'vitest';
import { createDeferredWorker } from '../src/deferred';
import type { WorkerLike } from '../src/types';

const createWorker = () =>
  ({ postMessage: vi.fn(), terminate: vi.fn(), addEventListener: vi.fn() }) satisfies WorkerLike;

describe('createDeferredWorker', () => {
  it('repeats everything in order once the code is there, then passes it on directly', async () => {
    const worker = createWorker();
    const deferred = createDeferredWorker(async () => () => worker);
    const listener = vi.fn();
    deferred.addEventListener('message', listener);
    deferred.postMessage({ type: 'pause' });
    deferred.postMessage({ type: 'resume' });
    expect(worker.postMessage).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledTimes(2));
    expect(worker.addEventListener).toHaveBeenCalledWith('message', listener);
    expect(worker.postMessage.mock.calls).toEqual([[{ type: 'pause' }], [{ type: 'resume' }]]);
    deferred.terminate();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('starts nothing when it was terminated in the meantime', async () => {
    const create = vi.fn(createWorker);
    const deferred = createDeferredWorker(async () => create);
    deferred.terminate();
    await new Promise((resolve) => setTimeout(resolve));
    expect(create).not.toHaveBeenCalled();
  });

  it('reports a worker that cannot start', async () => {
    const listener = vi.fn();
    const deferred = createDeferredWorker(async () => () => {
      throw new Error('blocked by CSP');
    });
    deferred.addEventListener('message', listener);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
    expect(listener.mock.calls[0]?.[0].data).toEqual({
      type: 'load-error',
      message: 'The model worker could not start: blocked by CSP',
      unavailable: true,
    });
  });
});
