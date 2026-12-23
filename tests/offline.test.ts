import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerOffline, type OfflineStatus } from '../src/offline';

type Listener = () => void;

function createWorker(state: string) {
  const listeners: Listener[] = [];
  return {
    state,
    addEventListener: (_type: string, listener: Listener) => void listeners.push(listener),
    become(next: string) {
      this.state = next;
      for (const listener of listeners) listener();
    },
  };
}

function stubPage(register: unknown, href = 'https://example.com/web-slm/index.html'): void {
  vi.stubGlobal('location', new URL(href));
  vi.stubGlobal('document', { baseURI: href });
  vi.stubGlobal('navigator', register ? { serviceWorker: { register } } : {});
}

afterEach(() => vi.unstubAllGlobals());

describe('registerOffline', () => {
  it('registers next to the page, and is ready once the files are stored', async () => {
    const worker = createWorker('installing');
    const register = vi.fn(async (_url: URL, _options: object) => ({ installing: worker }));
    stubPage(register);
    const seen: OfflineStatus[] = [];
    const registered = registerOffline((status) => seen.push(status));
    await vi.waitFor(() => expect(register).toHaveBeenCalled());
    expect(String(register.mock.calls[0]?.[0])).toBe('https://example.com/web-slm/sw.js');
    expect(register.mock.calls[0]?.[1]).toEqual({ scope: '/web-slm/' });
    worker.become('installed');
    expect(seen).toEqual(['installing']);
    worker.become('activated');
    expect(await registered).toBe('ready');
    expect(seen).toEqual(['installing', 'ready']);
  });

  it('is ready at once on a later visit', async () => {
    stubPage(async () => ({ active: createWorker('activated') }));
    expect(await registerOffline()).toBe('ready');
  });

  it('reports files that could not be stored', async () => {
    const worker = createWorker('installing');
    stubPage(async () => ({ installing: worker }));
    const registered = registerOffline();
    await Promise.resolve();
    worker.become('redundant');
    expect(await registered).toBe('failed');
  });

  it('reports a refused registration', async () => {
    stubPage(() => Promise.reject(new Error('SecurityError')));
    expect(await registerOffline()).toBe('failed');
  });

  it.each([
    ['without service workers', null, 'https://example.com/'],
    ['on a file', vi.fn(), 'file:///tmp/index.html'],
  ])('does nothing %s', async (_name, register, href) => {
    stubPage(register, href);
    expect(await registerOffline()).toBe('unsupported');
    if (register) expect(register).not.toHaveBeenCalled();
  });
});
