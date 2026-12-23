/**
 * Keeps model weights in the Origin Private File System (OPFS). Unlike the Cache API, which only
 * takes complete responses, it can hold half a download, so an interrupted one continues later.
 *
 * Per URL there is `<name>` once the file is complete, or `<name>.part` with `<name>.meta.json`
 * while it is not. The name is the encoded URL, because a complete file has no metadata.
 */

const DIRECTORY = 'web-slm-models';
const PART = '.part';
const META = '.meta.json';
/** File systems commonly allow 255 bytes. */
const MAX_NAME_LENGTH = 240;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

/** Contents of `.meta.json`. */
export interface DownloadMeta {
  url: string;
  etag: string | null;
  lastModified: string | null;
  contentLength: number;
  /** Bytes known to be on disk. The file can be longer after a crash. */
  bytesWritten: number;
  modelId: string | null;
}

export interface StoredFiles {
  /** Complete files. */
  files: number;
  bytes: number;
  /** Bytes of unfinished downloads, which the next attempt does not have to fetch. */
  partialBytes: number;
  modelIds: string[];
}

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** The big files. Everything else is small enough for the Cache API. */
export function isWeightFile(url: string): boolean {
  return /\.(onnx|onnx_data(_\d+)?|bin|safetensors)$/.test(url.replace(/[?#].*$/, ''));
}

/** Works for every host that follows the Hub's `/<owner>/<name>/resolve/<revision>/` layout. */
export function modelIdOf(url: string): string | null {
  return /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/resolve\//.exec(url)?.[1] ?? null;
}

const nameOf = (url: string): string | null => {
  const name = encodeURIComponent(url);
  return /^https?:/.test(url) && name.length <= MAX_NAME_LENGTH ? name : null;
};

const isMissing = (error: unknown): boolean =>
  error instanceof Error && error.name === 'NotFoundError';

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Null when OPFS is missing or refused, or when the directory does not exist yet. */
async function openDirectory(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(DIRECTORY, { create });
  } catch {
    return null;
  }
}

/** Private windows can have the API and still refuse to use it, so this tries it. */
export async function isOpfsAvailable(): Promise<boolean> {
  try {
    await navigator.storage.getDirectory();
    return true;
  } catch {
    return false;
  }
}

async function openFile(directory: FileSystemDirectoryHandle, name: string): Promise<File | null> {
  try {
    return await (await directory.getFileHandle(name)).getFile();
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function removeFile(directory: FileSystemDirectoryHandle, name: string): Promise<void> {
  await directory.removeEntry(name).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
}

interface FileWriter {
  /** How often to call `commit`. */
  readonly commitBytes: number;
  read(start: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
  /** Appends. */
  write(chunk: Uint8Array<ArrayBuffer>): Promise<void>;
  /** Empties the file. */
  restart(): Promise<void>;
  /** Makes sure that what was written survives the tab. */
  commit(): Promise<void>;
  close(): Promise<void>;
}

/** Opens the file for appending at `offset` and drops what comes after it. Locks the file. */
async function openWriter(handle: FileSystemFileHandle, offset: number): Promise<FileWriter> {
  let position = offset;
  // Only workers have it. Some browsers have nothing else.
  if (typeof handle.createSyncAccessHandle === 'function') {
    const access = await handle.createSyncAccessHandle();
    try {
      // Awaited, because these were asynchronous in the first browsers that had them.
      await access.truncate(offset);
    } catch (error) {
      await access.close();
      throw error;
    }
    return {
      commitBytes: 4 * 1024 * 1024,
      async read(start, length) {
        const bytes = new Uint8Array(length);
        if (access.read(bytes, { at: start }) !== length) throw new Error('A stored file is too short.');
        return bytes;
      },
      async write(chunk) {
        // A full disk can shorten the write instead of failing it.
        if (access.write(chunk, { at: position }) !== chunk.byteLength) {
          throw new Error('The browser storage is full.');
        }
        position += chunk.byteLength;
      },
      async restart() {
        await access.truncate(0);
        position = 0;
      },
      commit: async () => access.flush(),
      close: async () => access.close(),
    };
  }

  const existing = await handle.getFile();
  const open = async (): Promise<FileSystemWritableFileStream> => {
    const stream = await handle.createWritable({ keepExistingData: true });
    await stream.truncate(position);
    await stream.seek(position);
    return stream;
  };
  let stream = await open();
  return {
    // Data only counts once the stream is closed, and opening it again copies the file.
    commitBytes: 64 * 1024 * 1024,
    read: async (start, length) =>
      new Uint8Array(await existing.slice(start, start + length).arrayBuffer()),
    async write(chunk) {
      await stream.write(chunk);
      position += chunk.byteLength;
    },
    async restart() {
      await stream.truncate(0);
      await stream.seek(0);
      position = 0;
    },
    async commit() {
      await stream.close();
      stream = await open();
    },
    close: () => stream.close(),
  };
}

async function readMeta(
  directory: FileSystemDirectoryHandle,
  name: string,
): Promise<DownloadMeta | null> {
  const file = await openFile(directory, name + META);
  if (!file) return null;
  try {
    const meta = JSON.parse(await file.text()) as DownloadMeta;
    return meta.contentLength > 0 && meta.bytesWritten >= 0 ? meta : null;
  } catch {
    // The tab was closed while it was written.
    return null;
  }
}

async function writeMeta(
  directory: FileSystemDirectoryHandle,
  name: string,
  meta: DownloadMeta,
): Promise<void> {
  const writer = await openWriter(await directory.getFileHandle(name + META, { create: true }), 0);
  try {
    await writer.write(new TextEncoder().encode(JSON.stringify(meta)));
  } finally {
    await writer.close();
  }
}

/** Turns a complete `.part` into the final file. */
async function finalize(directory: FileSystemDirectoryHandle, name: string): Promise<void> {
  const part = (await directory.getFileHandle(name + PART)) as FileSystemFileHandle & {
    // Not in the DOM types: `move` is only specified for OPFS.
    move?(name: string): Promise<void>;
  };
  // Without it the file stays a complete `.part`, which `findComplete` accepts too. Copying
  // instead could leave a truncated file under the final name.
  if (!part.move) return;
  await part.move(name);
  await removeFile(directory, name + META);
}

async function findComplete(
  directory: FileSystemDirectoryHandle,
  name: string,
): Promise<File | null> {
  const file = await openFile(directory, name);
  if (file) return file;
  // The tab was closed between the last byte and the renaming.
  const meta = await readMeta(directory, name);
  if (!meta || meta.bytesWritten !== meta.contentLength) return null;
  const part = await openFile(directory, name + PART);
  if (part?.size !== meta.contentLength) return null;
  await finalize(directory, name).catch(() => {});
  return (await openFile(directory, name)) ?? part;
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

/** Downloads this context is writing. Clearing has to close their files first. */
const active = new Set<Download>();

/** One file being written. Its methods run one after the other, whoever calls them. */
class Download {
  private queue: Promise<unknown> = Promise.resolve();
  private isOpen = true;
  private uncommitted = 0;

  constructor(
    private readonly directory: FileSystemDirectoryHandle,
    private readonly name: string,
    private readonly writer: FileWriter,
    private readonly meta: DownloadMeta,
  ) {
    active.add(this);
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  private async commit(): Promise<void> {
    await this.writer.commit();
    // After the data, so that it never promises more than there is.
    await writeMeta(this.directory, this.name, this.meta);
    this.uncommitted = 0;
  }

  private async close(): Promise<void> {
    this.isOpen = false;
    active.delete(this);
    await this.writer.close();
  }

  private async drop(): Promise<void> {
    await this.close().catch(() => {});
    await removeFile(this.directory, this.name + PART).catch(() => {});
    await removeFile(this.directory, this.name + META).catch(() => {});
  }

  read(start: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.run(() => this.writer.read(start, length));
  }

  /** A failure to store only costs the stored copy: the page still gets the bytes. */
  append(chunk: Uint8Array<ArrayBuffer>): Promise<void> {
    return this.run(async () => {
      if (!this.isOpen) return;
      try {
        if (this.meta.bytesWritten + chunk.byteLength > this.meta.contentLength) {
          throw new Error('The server sent more than it announced.');
        }
        await this.writer.write(chunk);
        this.meta.bytesWritten += chunk.byteLength;
        this.uncommitted += chunk.byteLength;
        if (this.uncommitted >= this.writer.commitBytes) await this.commit();
      } catch (error) {
        console.warn('[web-slm] The download continues without being stored.', error);
        await this.drop();
      }
    });
  }

  save(): Promise<void> {
    return this.run(async () => {
      if (this.isOpen) await this.commit();
    });
  }

  /** Keeps what is there for the next attempt. */
  suspend(): Promise<void> {
    return this.run(async () => {
      if (!this.isOpen) return;
      await this.commit().catch(() => {});
      await this.close().catch(() => {});
    });
  }

  discard(): Promise<void> {
    return this.run(async () => {
      if (this.isOpen) await this.drop();
    });
  }

  /** Throws when bytes are missing. */
  async finish(): Promise<void> {
    const { bytesWritten, contentLength } = this.meta;
    if (this.isOpen && bytesWritten !== contentLength) {
      await this.suspend();
      throw new Error(`The download ended early, after ${bytesWritten} of ${contentLength} bytes.`);
    }
    await this.run(async () => {
      if (!this.isOpen) return;
      try {
        await this.commit();
        await this.close();
        await finalize(this.directory, this.name);
      } catch (error) {
        // The page has all bytes. The next load finds the complete part or downloads again.
        console.warn('[web-slm] A finished download could not be stored.', error);
      }
    });
  }
}

/** Writes down how far the running downloads are, for example because the visitor paused. */
export async function saveDownloads(): Promise<void> {
  await Promise.all([...active].map((download) => download.save().catch(() => {})));
}

const isStrong = (etag: string | null): etag is string => etag !== null && !etag.startsWith('W/');

/**
 * `If-Range` asks for the whole file if it changed. The answer still has to be checked, because
 * some servers, such as the CDN of the Hugging Face Hub, ignore it.
 */
async function requestRest(
  send: Fetch,
  meta: DownloadMeta,
  offset: number,
  init: RequestInit | undefined,
): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set('Range', `bytes=${offset}-`);
  if (!isStrong(meta.etag)) return send(meta.url, { ...init, headers });
  const conditional = new Headers(headers);
  conditional.set('If-Range', meta.etag);
  try {
    return await send(meta.url, { ...init, headers: conditional });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    // Unlike `Range`, `If-Range` needs a CORS preflight, which not every host answers.
    return send(meta.url, { ...init, headers });
  }
}

function isSameFile(response: Response, meta: DownloadMeta): boolean {
  const etag = response.headers.get('etag');
  if (etag && meta.etag) return etag === meta.etag;
  const lastModified = response.headers.get('last-modified');
  return !lastModified || !meta.lastModified || lastModified === meta.lastModified;
}

/** A 206 only fits if it starts where the file ends and belongs to the same version. */
function continuesAt(response: Response, meta: DownloadMeta, offset: number): boolean {
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
  return (
    range !== null &&
    Number(range[1]) === offset &&
    Number(range[2]) === meta.contentLength - 1 &&
    Number(range[3]) === meta.contentLength &&
    isSameFile(response, meta)
  );
}

/** Whether a 416 means that there is nothing left to download. */
function isWholeFile(response: Response, meta: DownloadMeta, offset: number): boolean {
  return (
    response.headers.get('content-range') === `bytes */${offset}` &&
    meta.etag !== null &&
    response.headers.get('etag') === meta.etag
  );
}

function toResponse(body: BodyInit, length: number, etag: string | null): Response {
  return new Response(body, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(length),
      ...(etag ? { etag } : {}),
    },
  });
}

/** The complete file, or null. Never uses the network. */
export async function readStoredFile(url: string): Promise<Response | null> {
  const name = nameOf(url);
  const directory = name && (await openDirectory(false));
  if (!directory) return null;
  try {
    const file = await findComplete(directory, name);
    return file && toResponse(file.stream(), file.size, null);
  } catch {
    return null;
  }
}

/**
 * Fetches a file through OPFS: a complete file is served from there, a partial one is continued,
 * and new bytes are stored while they are passed on. The caller always sees a complete `200`.
 * Without OPFS, or while another tab writes the same file, this is just `send(url, init)`.
 */
export async function fetchThroughStorage(
  url: string,
  init: RequestInit | undefined,
  send: Fetch,
): Promise<Response> {
  const stored = await readStoredFile(url);
  if (stored) return stored;

  const name = nameOf(url);
  const directory = name && (await openDirectory(true));
  if (!directory) return send(url, init);

  let meta: DownloadMeta | null;
  /** Bytes that are already here. */
  let offset: number;
  let writer: FileWriter;
  try {
    meta = await readMeta(directory, name);
    const handle = await directory.getFileHandle(name + PART, { create: true });
    offset = meta ? Math.min(meta.bytesWritten, (await handle.getFile()).size) : 0;
    writer = await openWriter(handle, offset);
  } catch (error) {
    console.warn('[web-slm] The download cannot be resumed later.', error);
    return send(url, init);
  }
  const removePart = async (): Promise<void> => {
    await writer.close().catch(() => {});
    await removeFile(directory, name + PART).catch(() => {});
    await removeFile(directory, name + META).catch(() => {});
  };

  let response: Response;
  try {
    response = meta && offset > 0 ? await requestRest(send, meta, offset, init) : await send(url, init);
    if (meta && response.status === 416 && isWholeFile(response, meta, offset)) {
      await writer.close();
      await writeMeta(directory, name, { ...meta, contentLength: offset, bytesWritten: offset });
      return (await readStoredFile(url)) ?? (await send(url, init));
    }
    const isUseless =
      response.status === 416 ||
      (response.status === 206 && !(meta && continuesAt(response, meta, offset)));
    if (isUseless) {
      await response.body?.cancel();
      response = await send(url, init);
    }
  } catch (error) {
    if (offset === 0) await removePart();
    else await writer.close().catch(() => {});
    throw error;
  }

  if (!response.ok && offset > 0) {
    // An error says nothing about the part, so it stays for the next attempt.
    await writer.close().catch(() => {});
    return response;
  }
  if (response.status !== 206 || !meta) {
    // The whole file, because nothing was stored, the file changed or `Range` was ignored.
    offset = 0;
    meta = {
      url,
      etag: response.headers.get('etag'),
      lastModified: response.headers.get('last-modified'),
      contentLength: Number(response.headers.get('content-length')),
      bytesWritten: 0,
      modelId: modelIdOf(url),
    };
    // The length of a compressed response is not that of the file, so nothing could be verified.
    const isVerifiable =
      response.status === 200 && meta.contentLength > 0 && !response.headers.has('content-encoding');
    try {
      if (isVerifiable) {
        await writer.restart();
        await writeMeta(directory, name, meta);
      } else {
        await removePart();
        return response;
      }
    } catch (error) {
      console.warn('[web-slm] The download cannot be resumed later.', error);
      await removePart();
      return response;
    }
  }
  if (!response.body) {
    await writer.close().catch(() => {});
    return response;
  }

  const { contentLength, etag } = meta;
  const download = new Download(directory, name, writer, { ...meta, bytesWritten: offset });
  const reader = response.body.getReader();
  let replayed = 0;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(controller) {
        try {
          if (replayed < offset) {
            const chunk = await download.read(replayed, Math.min(READ_CHUNK_BYTES, offset - replayed));
            replayed += chunk.byteLength;
            controller.enqueue(chunk);
            return;
          }
          const { done, value } = await reader.read();
          if (done) {
            await download.finish();
            controller.close();
          } else {
            await download.append(value);
            controller.enqueue(value);
          }
        } catch (error) {
          await download.suspend();
          throw error;
        }
      },
      async cancel(reason) {
        await download.suspend();
        await reader.cancel(reason);
      },
    },
    // Nothing is read ahead, so a caller that stops reading stops the transfer.
    { highWaterMark: 0 },
  );
  return toResponse(body, contentLength, etag);
}

// ---------------------------------------------------------------------------
// Inspecting and clearing
// ---------------------------------------------------------------------------

/** Counts stored files, optionally only those belonging to one model. */
export async function inspectStoredFiles(modelId?: string): Promise<StoredFiles> {
  const result: StoredFiles = { files: 0, bytes: 0, partialBytes: 0, modelIds: [] };
  const directory = await openDirectory(false);
  if (!directory) return result;
  const modelIds = new Set<string>();
  for await (const [entry, handle] of directory.entries()) {
    if (handle.kind !== 'file' || entry.endsWith(META)) continue;
    const isPart = entry.endsWith(PART);
    const name = isPart ? entry.slice(0, -PART.length) : entry;
    const owner = modelIdOf(decodeURIComponent(name));
    if (modelId && owner !== modelId) continue;
    // A download that finishes meanwhile renames its file.
    const size = (await openFile(directory, entry))?.size ?? 0;
    const meta = isPart ? await readMeta(directory, name).catch(() => null) : null;
    if (!isPart || (meta && meta.bytesWritten === meta.contentLength && size === meta.contentLength)) {
      result.files += 1;
      result.bytes += size;
    } else {
      result.partialBytes += size;
    }
    if (owner && size > 0) modelIds.add(owner);
  }
  result.modelIds = [...modelIds];
  return result;
}

/** Bytes on disk of the weight file ending in `suffix`, whether it is complete or not. */
export async function getStoredBytes(modelId: string, suffix: string): Promise<number> {
  const directory = await openDirectory(false);
  if (!directory) return 0;
  for await (const entry of directory.keys()) {
    if (entry.endsWith(META)) continue;
    const url = decodeURIComponent(entry.endsWith(PART) ? entry.slice(0, -PART.length) : entry);
    if (modelIdOf(url) === modelId && url.endsWith(suffix)) {
      return (await openFile(directory, entry))?.size ?? 0;
    }
  }
  return 0;
}

/** Downloads of this context go on, but are no longer stored. */
export async function clearStoredFiles(): Promise<void> {
  await Promise.all([...active].map((download) => download.discard()));
  if (!(await openDirectory(false))) return;
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(DIRECTORY, { recursive: true }).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/** Whether the browser promised not to evict this site's data. Null when it does not say. */
export async function isStoragePersisted(): Promise<boolean | null> {
  try {
    return await navigator.storage.persisted();
  } catch {
    return null;
  }
}

/**
 * Asks the browser to keep the model when it runs out of space. Firefox shows a prompt, so only
 * call it after the visitor asked for the model. Exists only on the page, not in workers.
 */
export async function requestPersistence(): Promise<boolean | null> {
  try {
    return (await navigator.storage.persisted()) || (await navigator.storage.persist());
  } catch {
    return null;
  }
}
