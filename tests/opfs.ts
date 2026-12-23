/**
 * In-memory stand-in for the parts of OPFS that `src/storage.ts` uses. Like a browser, it locks
 * a file while an access handle is open, and only keeps what a writable stream wrote once the
 * stream is closed.
 */
export interface FakeOpfsOptions {
  /** `false` behaves like the page, where only `createWritable` exists. */
  syncAccess?: boolean;
  /** `false` behaves like a browser that cannot rename files. */
  canMove?: boolean;
  /** Writes past this many bytes in one file are cut short, as on a full disk. */
  maxFileBytes?: number;
}

const domError = (name: string): DOMException => new DOMException(`${name} (fake)`, name);

export function createFakeOpfs(options: FakeOpfsOptions = {}) {
  const { syncAccess = true, canMove = true, maxFileBytes = Infinity } = options;
  const directories = new Map<string, Map<string, Uint8Array<ArrayBuffer>>>();
  const locked = new Set<string>();

  function resize(files: Map<string, Uint8Array<ArrayBuffer>>, name: string, size: number): void {
    const bytes = new Uint8Array(size);
    bytes.set((files.get(name) ?? new Uint8Array()).subarray(0, size));
    files.set(name, bytes);
  }

  function writeAt(
    files: Map<string, Uint8Array<ArrayBuffer>>,
    name: string,
    chunk: Uint8Array,
    at: number,
  ): number {
    const length = Math.max(0, Math.min(chunk.byteLength, maxFileBytes - at));
    if (at + length > (files.get(name)?.byteLength ?? 0)) resize(files, name, at + length);
    files.get(name)?.set(chunk.subarray(0, length), at);
    return length;
  }

  const fileHandle = (files: Map<string, Uint8Array<ArrayBuffer>>, name: string) => ({
    kind: 'file',
    name,
    async getFile() {
      const bytes = files.get(name);
      if (!bytes) throw domError('NotFoundError');
      return new File([bytes.slice()], name);
    },
    ...(syncAccess
      ? {
          async createSyncAccessHandle() {
            if (locked.has(name)) throw domError('NoModificationAllowedError');
            locked.add(name);
            return {
              read: (target: Uint8Array, { at }: { at: number }) => {
                const source = (files.get(name) ?? new Uint8Array()).subarray(at, at + target.length);
                target.set(source);
                return source.length;
              },
              write: (chunk: Uint8Array, { at }: { at: number }) => writeAt(files, name, chunk, at),
              truncate: (size: number) => resize(files, name, size),
              flush: () => {},
              close: () => void locked.delete(name),
            };
          },
        }
      : {
          async createWritable() {
            const swap = new Map([[name, (files.get(name) ?? new Uint8Array()).slice()]]);
            let position = 0;
            return {
              truncate: async (size: number) => resize(swap, name, size),
              seek: async (offset: number) => void (position = offset),
              write: async (chunk: Uint8Array) => {
                if (writeAt(swap, name, chunk, position) !== chunk.byteLength) {
                  throw domError('QuotaExceededError');
                }
                position += chunk.byteLength;
              },
              close: async () => void files.set(name, swap.get(name) ?? new Uint8Array()),
            };
          },
        }),
    ...(canMove
      ? {
          async move(target: string) {
            if (locked.has(name)) throw domError('NoModificationAllowedError');
            const bytes = files.get(name);
            if (!bytes) throw domError('NotFoundError');
            files.set(target, bytes);
            files.delete(name);
          },
        }
      : {}),
  });

  const directoryHandle = (files: Map<string, Uint8Array<ArrayBuffer>>) => ({
    async getFileHandle(name: string, { create = false } = {}) {
      if (!files.has(name)) {
        if (!create) throw domError('NotFoundError');
        files.set(name, new Uint8Array());
      }
      return fileHandle(files, name);
    },
    async removeEntry(name: string) {
      if (locked.has(name)) throw domError('NoModificationAllowedError');
      if (!files.delete(name)) throw domError('NotFoundError');
    },
    async *entries() {
      for (const name of [...files.keys()]) yield [name, fileHandle(files, name)] as const;
    },
    async *keys() {
      yield* [...files.keys()];
    },
  });

  const root = {
    async getDirectoryHandle(name: string, { create = false } = {}) {
      if (!directories.has(name)) {
        if (!create) throw domError('NotFoundError');
        directories.set(name, new Map());
      }
      return directoryHandle(directories.get(name) ?? new Map());
    },
    async removeEntry(name: string) {
      if ([...(directories.get(name)?.keys() ?? [])].some((file) => locked.has(file))) {
        throw domError('NoModificationAllowedError');
      }
      if (!directories.delete(name)) throw domError('NotFoundError');
    },
  };

  return {
    getDirectory: async () => root,
    locked,
    /** Names and contents of the files in the only directory. */
    get files(): Map<string, Uint8Array<ArrayBuffer>> {
      return [...directories.values()][0] ?? new Map();
    },
  };
}

/** In-memory Cache API with the methods `src/cache.ts` uses. */
export function createFakeCaches() {
  const buckets = new Map<string, Map<string, Response>>();
  const bucket = (entries: Map<string, Response>) => ({
    keys: async () => [...entries.keys()].map((url) => ({ url })),
    match: async (request: string | { url: string }) =>
      entries.get(typeof request === 'string' ? request : request.url)?.clone(),
    put: async (url: string, response: Response) => void entries.set(url, response),
  });
  return {
    buckets,
    has: async (name: string) => buckets.has(name),
    open: async (name: string) => {
      const entries = buckets.get(name) ?? new Map<string, Response>();
      buckets.set(name, entries);
      return bucket(entries);
    },
    delete: async (name: string) => buckets.delete(name),
  };
}
