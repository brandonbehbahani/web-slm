/**
 * Keeps the attention states (`past_key_values`) of the last prompt, so that the next prompt
 * only has to process what comes after the part they share. The states of a token depend on
 * nothing but the tokens before it, so comparing token ids is all the validation needed: other
 * facts, instructions or questions simply share a shorter prefix.
 *
 * Free of Transformers.js imports: the worker passes in how to read and create tensors.
 */

export type KVData =
  | Float32Array<ArrayBufferLike>
  | Uint16Array<ArrayBufferLike>
  | (ArrayBufferView & { length: number; subarray(start: number, end: number): KVData });

export interface KVTensor {
  readonly type: string;
  /** `[batch, heads, sequence, size]` */
  readonly dims: readonly number[];
}

export interface KVBackend<T extends KVTensor> {
  /** Copies the values to the CPU if they are on the GPU. */
  read(tensor: T): Promise<KVData>;
  create(type: string, data: KVData, dims: number[]): T;
}

export interface ReusedPrefix<T> {
  /** Number of tokens the states cover. */
  length: number;
  states: Record<string, T>;
}

type TokenIds = ArrayLike<bigint>;

interface StoredPrompt {
  ids: TokenIds;
  states: Record<string, { type: string; dims: number[]; data: KVData }>;
}

export function commonPrefixLength(a: TokenIds, b: TokenIds): number {
  const end = Math.min(a.length, b.length);
  let length = 0;
  while (length < end && a[length] === b[length]) length += 1;
  return length;
}

/** Copies the first `length` positions of a `[batch, heads, sequence, size]` tensor. */
export function cropSequence(data: KVData, dims: readonly number[], length: number): KVData {
  const [batch = 0, heads = 0, sequence = 0, size = 0] = dims;
  const Data = data.constructor as new (length: number) => Float32Array;
  const cropped = new Data(batch * heads * length * size);
  for (let row = 0; row < batch * heads; row += 1) {
    const start = row * sequence * size;
    cropped.set(data.subarray(start, start + length * size) as Float32Array, row * length * size);
  }
  return cropped;
}

/** Recurrent and convolution states ("past_conv…") cannot be cut back to an earlier token. */
const isCroppable = (name: string, { dims }: KVTensor, length: number): boolean =>
  name.startsWith('past_key_values.') && dims.length === 4 && (dims[2] ?? 0) >= length;

export function createPrefixCache<T extends KVTensor>(backend: KVBackend<T>) {
  let stored: StoredPrompt | null = null;
  let supported = true;

  return {
    /** False once a model turned out to have no states that can be reused. */
    get supported(): boolean {
      return supported;
    },

    /**
     * States for the longest prefix shared with the stored prompt, or null when there is none.
     * They are copies, because generation replaces and releases the tensors it is given.
     */
    reuse(ids: TokenIds): ReusedPrefix<T> | null {
      if (!stored) return null;
      // The model needs at least one token to continue from.
      const length = Math.min(commonPrefixLength(stored.ids, ids), ids.length - 1);
      if (length <= 0) return null;
      const states: Record<string, T> = {};
      for (const [name, { type, dims, data }] of Object.entries(stored.states)) {
        const cropped = cropSequence(data, dims, length);
        states[name] = backend.create(type, cropped, [dims[0] ?? 1, dims[1] ?? 0, length, dims[3] ?? 0]);
      }
      return { length, states };
    },

    /** Remembers a prompt. `states` may also cover the answer that followed, which is left out. */
    async store(ids: TokenIds, states: Record<string, T>): Promise<void> {
      stored = null;
      const entries = Object.entries(states);
      supported =
        entries.length > 0 && entries.every(([name, tensor]) => isCroppable(name, tensor, ids.length));
      if (!supported) return;
      const copies: StoredPrompt['states'] = {};
      for (const [name, tensor] of entries) {
        const { type, dims } = tensor;
        copies[name] = {
          type,
          dims: [dims[0] ?? 1, dims[1] ?? 0, ids.length, dims[3] ?? 0],
          data: cropSequence(await backend.read(tensor), dims, ids.length),
        };
      }
      stored = { ids, states: copies };
    },

    /** Forgets the prompt, for example after an error. */
    clear(): void {
      stored = null;
    },

    /** Starts over for another model. */
    reset(): void {
      stored = null;
      supported = true;
    },
  };
}
