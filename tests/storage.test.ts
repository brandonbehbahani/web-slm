import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkStorage, clearModelCache, inspectModelCache, modelCache } from '../src/cache';
import { DEFAULT_MODEL_ID, getDownloadBytes } from '../src/models';
import {
  fetchThroughStorage,
  isStoragePersisted,
  isWeightFile,
  modelIdOf,
  readStoredFile,
  requestPersistence,
  saveDownloads,
  type DownloadMeta,
} from '../src/storage';
import { createFakeCaches, createFakeOpfs, type FakeOpfsOptions } from './opfs';

const MODEL = 'acme/tiny';
const SIZE = 300_000;
const HALF = 150_000;
/** No two parts are the same, so a gap or an overlap cannot go unnoticed. */
const CONTENT = Uint8Array.from({ length: SIZE }, (_, index) => (index * 31 + (index >> 8)) % 251);

/** What the server does, changed per test. */
const behaviour = {
  content: CONTENT as Uint8Array,
  etag: '"v1"' as string | null,
  ranges: true,
  /** Like the CDN of the Hugging Face Hub. */
  ignoresIfRange: false,
  /** Closes the connection after this many bytes. */
  dropAfter: null as number | null,
  status: null as number | null,
  extraHeaders: {} as Record<string, string>,
};
let requests: IncomingHttpHeaders[] = [];
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    requests.push(request.headers);
    const { content, etag, ranges, ignoresIfRange, dropAfter, status, extraHeaders } = behaviour;
    const headers: Record<string, string | number> = { ...extraHeaders, ...(etag ? { etag } : {}) };
    if (status) {
      response.writeHead(status, headers).end();
      return;
    }
    const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? '')?.[1] ?? NaN);
    const ifRange = request.headers['if-range'];
    const usesRange =
      ranges && !Number.isNaN(start) && (ignoresIfRange || !ifRange || ifRange === etag);
    if (usesRange && start >= content.length) {
      response.writeHead(416, { ...headers, 'content-range': `bytes */${content.length}` }).end();
      return;
    }
    const body = usesRange ? content.subarray(start) : content;
    if (usesRange) headers['content-range'] = `bytes ${start}-${content.length - 1}/${content.length}`;
    response.writeHead(usesRange ? 206 : 200, { 'content-length': body.length, ...headers });
    if (dropAfter === null) response.end(body);
    else response.write(body.subarray(0, dropAfter), () => setTimeout(() => response.destroy(), 20));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  url = `http://127.0.0.1:${port}/${MODEL}/resolve/main/onnx/model_int8.onnx`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

let opfs: ReturnType<typeof createFakeOpfs>;
let cacheApi: ReturnType<typeof createFakeCaches>;

function install(options: FakeOpfsOptions = {}, storage: object = {}): void {
  opfs = createFakeOpfs(options);
  cacheApi = createFakeCaches();
  vi.stubGlobal('caches', cacheApi);
  vi.stubGlobal('navigator', { storage: { getDirectory: opfs.getDirectory, ...storage } });
}

beforeEach(() => {
  requests = [];
  Object.assign(behaviour, {
    content: CONTENT,
    etag: '"v1"',
    ranges: true,
    ignoresIfRange: false,
    dropAfter: null,
    status: null,
    extraHeaders: {},
  });
  install();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const download = (): Promise<Response> => fetchThroughStorage(url, undefined, fetch);
const bytesOf = async (response: Response): Promise<Uint8Array> =>
  new Uint8Array(await response.arrayBuffer());
/** Compares without printing 300,000 numbers when it fails. */
const isContent = (bytes: Uint8Array | undefined, expected: Uint8Array = CONTENT): boolean =>
  bytes !== undefined && Buffer.compare(bytes, expected) === 0;

const file = (suffix = ''): Uint8Array | undefined =>
  opfs.files.get(encodeURIComponent(url) + suffix);
const meta = (): DownloadMeta | null => {
  const bytes = file('.meta.json');
  return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as DownloadMeta) : null;
};

/** Starts a download that breaks halfway. */
async function interrupt(): Promise<void> {
  behaviour.dropAfter = HALF;
  await expect(download().then(bytesOf)).rejects.toThrow();
  behaviour.dropAfter = null;
  requests = [];
}

describe('file names', () => {
  it('recognises weights and the model they belong to', () => {
    for (const name of ['m.onnx', 'm.onnx_data', 'm.onnx_data_3', 'm.bin', 'm.safetensors', 'm.onnx?x=1']) {
      expect(isWeightFile(`https://host/a/b/resolve/main/${name}`)).toBe(true);
    }
    expect(isWeightFile('https://host/a/b/resolve/main/tokenizer.json')).toBe(false);
    expect(modelIdOf(url)).toBe(MODEL);
    expect(modelIdOf('https://host/runtime.wasm')).toBeNull();
  });
});

describe.each([
  ['with access handles', {}],
  ['with writable streams', { syncAccess: false }],
])('downloads %s', (_name, options) => {
  beforeEach(() => install(options));

  it('stores a file while passing it on, and serves it without the network afterwards', async () => {
    const first = await download();
    expect(first.status).toBe(200);
    expect(first.headers.get('content-length')).toBe(String(SIZE));
    expect(isContent(await bytesOf(first))).toBe(true);
    expect([...opfs.files.keys()]).toEqual([encodeURIComponent(url)]);
    expect(isContent(file())).toBe(true);
    expect(opfs.locked.size).toBe(0);

    requests = [];
    const second = await download();
    expect(second.headers.get('content-length')).toBe(String(SIZE));
    expect(isContent(await bytesOf(second))).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it('continues after a dropped connection', async () => {
    await interrupt();
    expect(meta()).toEqual({
      url,
      etag: '"v1"',
      lastModified: null,
      contentLength: SIZE,
      bytesWritten: HALF,
      modelId: MODEL,
    });
    expect(isContent(file('.part'), CONTENT.subarray(0, HALF))).toBe(true);

    const response = await download();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(SIZE));
    expect(isContent(await bytesOf(response))).toBe(true);
    expect(requests).toEqual([
      expect.objectContaining({ range: `bytes=${HALF}-`, 'if-range': '"v1"' }),
    ]);
    expect([...opfs.files.keys()]).toEqual([encodeURIComponent(url)]);
  });

  it('continues after the reader stopped in the middle', async () => {
    const reader = (await download()).body?.getReader();
    const read = (await reader?.read())?.value?.byteLength ?? 0;
    expect(read).toBeGreaterThan(0);
    await reader?.cancel();
    expect(meta()?.bytesWritten).toBe(read);
    expect(opfs.locked.size).toBe(0);

    requests = [];
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(requests[0]?.range).toBe(`bytes=${read}-`);
  });

  it('starts over when the file changed', async () => {
    await interrupt();
    const changed = CONTENT.map((value) => value ^ 1);
    Object.assign(behaviour, { content: changed, etag: '"v2"' });
    expect(isContent(await bytesOf(await download()), changed)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(isContent(file(), changed)).toBe(true);
  });
});

describe('resuming', () => {
  it('does not trust a 206 of another version', async () => {
    await interrupt();
    const changed = CONTENT.map((value) => value ^ 1);
    Object.assign(behaviour, { content: changed, etag: '"v2"', ignoresIfRange: true });
    expect(isContent(await bytesOf(await download()), changed)).toBe(true);
    expect(requests.map(({ range }) => range)).toEqual([`bytes=${HALF}-`, undefined]);
  });

  it('does not trust a 206 that starts elsewhere', async () => {
    await interrupt();
    const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!new Headers(init?.headers).has('range')) return fetch(input, init);
      return new Response(CONTENT, {
        status: 206,
        headers: { etag: '"v1"', 'content-range': `bytes 0-${SIZE - 1}/${SIZE}` },
      });
    });
    expect(isContent(await bytesOf(await fetchThroughStorage(url, undefined, send)))).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('starts over when the server ignores Range', async () => {
    await interrupt();
    behaviour.ranges = false;
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(requests).toHaveLength(1);
    expect(isContent(file())).toBe(true);
  });

  it('starts over after a 416', async () => {
    await interrupt();
    const shorter = CONTENT.slice(0, 1_000);
    Object.assign(behaviour, { content: shorter, etag: '"v2"', ignoresIfRange: true });
    expect(isContent(await bytesOf(await download()), shorter)).toBe(true);
    expect(requests.map(({ range }) => range)).toEqual([`bytes=${HALF}-`, undefined]);
  });

  it('keeps the file when a 416 says that nothing is missing', async () => {
    await interrupt();
    const whole = CONTENT.slice(0, HALF);
    Object.assign(behaviour, { content: whole, ignoresIfRange: true });
    expect(isContent(await bytesOf(await download()), whole)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(isContent(file(), whole)).toBe(true);
    expect(meta()).toBeNull();
  });

  it('works without an ETag', async () => {
    behaviour.etag = null;
    await interrupt();
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(requests[0]?.range).toBe(`bytes=${HALF}-`);
    expect(requests[0]).not.toHaveProperty('if-range');
  });

  it('drops If-Range when the host does not allow it', async () => {
    await interrupt();
    const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).has('if-range')) throw new TypeError('Failed to fetch');
      return fetch(input, init);
    });
    expect(isContent(await bytesOf(await fetchThroughStorage(url, undefined, send)))).toBe(true);
    expect(requests.map(({ range }) => range)).toEqual([`bytes=${HALF}-`]);
  });

  it('keeps the part while the server or the network has a problem', async () => {
    await interrupt();
    behaviour.status = 503;
    expect((await download()).status).toBe(503);
    await expect(
      fetchThroughStorage(url, undefined, () => Promise.reject(new TypeError('offline'))),
    ).rejects.toThrow('offline');
    expect(meta()?.bytesWritten).toBe(HALF);
    expect(opfs.locked.size).toBe(0);

    behaviour.status = null;
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(requests.at(-1)?.range).toBe(`bytes=${HALF}-`);
  });

  it('ignores bytes after the last known position, which a crash can leave behind', async () => {
    await interrupt();
    const part = new Uint8Array(HALF + 5_000).fill(7);
    part.set(CONTENT.subarray(0, HALF));
    opfs.files.set(`${encodeURIComponent(url)}.part`, part);
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(isContent(file())).toBe(true);
  });

  it('starts over when the metadata is unreadable', async () => {
    await interrupt();
    opfs.files.set(`${encodeURIComponent(url)}.meta.json`, new TextEncoder().encode('{"url":'));
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(requests[0]).not.toHaveProperty('range');
  });

  it('finishes a complete part without the network', async () => {
    await interrupt();
    const name = encodeURIComponent(url);
    opfs.files.set(`${name}.part`, CONTENT.slice());
    const complete = { ...meta(), bytesWritten: SIZE };
    opfs.files.set(`${name}.meta.json`, new TextEncoder().encode(JSON.stringify(complete)));
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(requests).toHaveLength(0);
    expect([...opfs.files.keys()]).toEqual([name]);
  });

  it('serves a complete file where files cannot be renamed', async () => {
    install({ canMove: false });
    await bytesOf(await download());
    requests = [];
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(requests).toHaveLength(0);
    expect(await inspectModelCache()).toMatchObject({ files: 1, bytes: SIZE, partialBytes: 0 });
  });
});

describe('verification', () => {
  it('rejects a file that ends early, and keeps what arrived', async () => {
    const send = async (): Promise<Response> =>
      new Response(CONTENT.slice(0, HALF), {
        headers: { 'content-length': String(SIZE), etag: '"v1"' },
      });
    const response = await fetchThroughStorage(url, undefined, send);
    await expect(response.arrayBuffer()).rejects.toThrow(`after ${HALF} of ${SIZE} bytes`);
    expect(file()).toBeUndefined();
    expect(meta()?.bytesWritten).toBe(HALF);
  });

  it.each([
    ['without a length', {}],
    ['compressed', { 'content-length': '10', 'content-encoding': 'gzip' }],
  ])('passes on a response %s without storing it', async (_name, headers: Record<string, string>) => {
    const response = await fetchThroughStorage(url, undefined, async () => new Response(CONTENT, { headers }));
    expect(isContent(await bytesOf(response))).toBe(true);
    expect(opfs.files.size).toBe(0);
  });

  it('leaves nothing behind after a 404', async () => {
    behaviour.status = 404;
    expect((await download()).status).toBe(404);
    expect(opfs.files.size).toBe(0);
  });
});

describe('without working storage', () => {
  it.each([
    ['is missing', {}],
    ['refuses', { getDirectory: () => Promise.reject(new DOMException('no', 'SecurityError')) }],
  ])('falls back to the Cache API when OPFS %s', async (_name, storage) => {
    vi.stubGlobal('navigator', { storage });
    const response = await download();
    expect(isContent(await bytesOf(response))).toBe(true);
    // What Transformers.js does with every response.
    await modelCache.put(url, new Response(CONTENT, { headers: { 'content-length': String(SIZE) } }));
    expect(isContent(await bytesOf((await modelCache.match(url)) as Response))).toBe(true);
    expect(await inspectModelCache()).toMatchObject({
      available: true,
      backend: 'cache-api',
      files: 1,
      bytes: SIZE,
      partialBytes: 0,
      modelIds: [MODEL],
    });
  });

  it.each([[{}], [{ syncAccess: false }]])('finishes the download when the disk is full: %j', async (options) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    install({ ...options, maxFileBytes: HALF });
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(warn).toHaveBeenCalled();
    expect(opfs.files.size).toBe(0);
    expect(opfs.locked.size).toBe(0);
  });

  it('downloads without storing while another tab writes the same file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = await download();
    expect(isContent(await bytesOf(await download()))).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
    expect(isContent(await bytesOf(first))).toBe(true);
    expect(isContent(file())).toBe(true);
  });

  it('reports when nothing can be stored', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('caches', undefined);
    expect(await inspectModelCache()).toEqual({
      available: false,
      backend: 'none',
      persisted: null,
      files: 0,
      bytes: 0,
      partialBytes: 0,
      modelIds: [],
    });
    expect(await modelCache.match(url)).toBeUndefined();
    await modelCache.put(url, new Response('x'));
    await clearModelCache();
  });
});

describe('modelCache', () => {
  const config = `https://huggingface.co/${MODEL}/resolve/main/config.json`;

  it('does not store weights twice', async () => {
    await bytesOf(await download());
    await modelCache.put(url, new Response(CONTENT));
    expect(cacheApi.buckets.size).toBe(0);
    expect(isContent(await bytesOf((await modelCache.match(url)) as Response))).toBe(true);
  });

  it('still finds weights of earlier versions, and keeps small files in the Cache API', async () => {
    await (await cacheApi.open('transformers-cache')).put(url, new Response('old weights'));
    expect(await (await modelCache.match(url))?.text()).toBe('old weights');
    await modelCache.put(config, new Response('{}'));
    expect(await (await modelCache.match(config))?.text()).toBe('{}');
    expect(opfs.files.size).toBe(0);
    expect((await inspectModelCache()).backend).toBe('cache-api');
  });
});

describe('inspecting and clearing', () => {
  it('covers complete files, unfinished ones and the Cache API', async () => {
    await interrupt();
    await modelCache.put(
      'https://huggingface.co/acme/other/resolve/main/config.json',
      new Response('{}', { headers: { 'content-length': '2' } }),
    );
    expect(await inspectModelCache()).toEqual({
      available: true,
      backend: 'opfs',
      persisted: null,
      files: 1,
      bytes: 2,
      partialBytes: HALF,
      modelIds: [MODEL, 'acme/other'],
    });
    expect(await inspectModelCache(MODEL)).toMatchObject({ files: 0, partialBytes: HALF, modelIds: [MODEL] });

    await clearModelCache();
    expect(opfs.files.size).toBe(0);
    expect(cacheApi.buckets.size).toBe(0);
    expect(await inspectModelCache()).toMatchObject({ files: 0, bytes: 0, partialBytes: 0, modelIds: [] });
    expect(await readStoredFile(url)).toBeNull();
  });

  it('creates nothing by looking', async () => {
    const getDirectoryHandle = vi.spyOn(await opfs.getDirectory(), 'getDirectoryHandle');
    await inspectModelCache();
    expect(getDirectoryHandle).toHaveBeenCalledWith('web-slm-models', { create: false });
    expect(cacheApi.buckets.size).toBe(0);
  });

  it('can clear during a download, which goes on', async () => {
    const response = await download();
    const reader = response.body?.getReader();
    let received = (await reader?.read())?.value?.byteLength ?? 0;
    await clearModelCache();
    for (;;) {
      const result = await reader?.read();
      if (!result || result.done) break;
      received += result.value.byteLength;
    }
    expect(received).toBe(SIZE);
    expect(opfs.files.size).toBe(0);
    expect(opfs.locked.size).toBe(0);
  });

  it('reports what could not be deleted, but clears the rest', async () => {
    await bytesOf(await download());
    await modelCache.put('https://host/acme/tiny/resolve/main/config.json', new Response('{}'));
    opfs.locked.add(encodeURIComponent(url));
    await expect(clearModelCache()).rejects.toThrow('NoModificationAllowedError');
    expect(cacheApi.buckets.size).toBe(0);
  });

  it('writes down the position when the visitor pauses', async () => {
    const reader = (await download()).body?.getReader();
    const read = (await reader?.read())?.value?.byteLength;
    expect(meta()?.bytesWritten).toBe(0);
    await saveDownloads();
    expect(meta()?.bytesWritten).toBe(read);
    await reader?.cancel();
  });
});

describe('checkStorage', () => {
  it('only needs space for what is missing', async () => {
    const size = getDownloadBytes(DEFAULT_MODEL_ID, 'int8') ?? 0;
    const name = encodeURIComponent(
      `https://huggingface.co/${DEFAULT_MODEL_ID}/resolve/main/onnx/model_int8.onnx`,
    );
    /** Just the size, instead of hundreds of megabytes. */
    const stubPart = (storedBytes: number): void => {
      const directory = {
        async *keys() {
          yield `${name}.meta.json`;
          yield `${name}.part`;
        },
        getFileHandle: async () => ({ getFile: async () => ({ size: storedBytes }) }),
      };
      const getDirectory = async () => ({ getDirectoryHandle: async () => directory });
      const estimate = async () => ({ quota: size / 2, usage: 0 });
      vi.stubGlobal('navigator', { storage: { getDirectory, estimate } });
    };
    stubPart(0);
    expect((await checkStorage(DEFAULT_MODEL_ID, 'int8'))?.requiredBytes).toBe(Math.ceil(size * 1.1));
    stubPart(0.6 * size);
    expect(await checkStorage(DEFAULT_MODEL_ID, 'int8')).toBeNull();
    // Another dtype is another file.
    expect(await checkStorage(DEFAULT_MODEL_ID, 'q4')).not.toBeNull();
  });
});

describe('persistence', () => {
  it('asks only once it is needed', async () => {
    const persist = vi.fn(async () => true);
    install({}, { persisted: async () => false, persist });
    expect(await isStoragePersisted()).toBe(false);
    expect((await inspectModelCache()).persisted).toBe(false);
    expect(persist).not.toHaveBeenCalled();
    expect(await requestPersistence()).toBe(true);

    install({}, { persisted: async () => true, persist });
    expect(await requestPersistence()).toBe(true);
    expect(persist).toHaveBeenCalledOnce();
  });

  it.each([
    ['missing', {}],
    ['failing', { persisted: async () => false, persist: () => Promise.reject(new Error('no')) }],
  ])('survives a %s API', async (_name, storage) => {
    vi.stubGlobal('navigator', { storage });
    expect(await requestPersistence()).toBeNull();
  });
});
