import { describe, expect, it } from 'vitest';
import { commonPrefixLength, createPrefixCache, cropSequence, type KVData } from '../src/kvcache';

interface FakeTensor {
  type: string;
  dims: number[];
  data: KVData;
}

const HEADS = 2;
const SIZE = 3;

/** Every value tells its head, position and place, so that a wrong copy is noticed. */
function tensor(sequence: number): FakeTensor {
  const data = new Float32Array(HEADS * sequence * SIZE);
  for (let head = 0; head < HEADS; head += 1) {
    for (let position = 0; position < sequence; position += 1) {
      for (let place = 0; place < SIZE; place += 1) {
        data[(head * sequence + position) * SIZE + place] = head * 1000 + position * 10 + place;
      }
    }
  }
  return { type: 'float32', dims: [1, HEADS, sequence, SIZE], data };
}

const states = (sequence: number): Record<string, FakeTensor> => ({
  'past_key_values.0.key': tensor(sequence),
  'past_key_values.0.value': tensor(sequence),
});

const ids = (...values: number[]): BigInt64Array => BigInt64Array.from(values, BigInt);

const createCache = () =>
  createPrefixCache<FakeTensor>({
    read: async ({ data }) => data,
    create: (type, data, dims) => ({ type, data, dims }),
  });

describe('commonPrefixLength', () => {
  it.each([
    [ids(1, 2, 3), ids(1, 2, 4), 2],
    [ids(1, 2), ids(1, 2, 3), 2],
    [ids(5), ids(1), 0],
    [ids(), ids(1), 0],
  ])('compares token ids (%#)', (a, b, expected) => {
    expect(commonPrefixLength(a, b)).toBe(expected);
  });
});

describe('cropSequence', () => {
  it('keeps the first positions of every head', () => {
    const { data, dims } = tensor(5);
    expect(cropSequence(data, dims, 2)).toEqual(tensor(2).data);
  });

  it('keeps the array type, which is how half precision is stored', () => {
    const cropped = cropSequence(new Uint16Array([1, 2, 3, 4]), [1, 2, 2, 1], 1);
    expect(cropped).toEqual(new Uint16Array([1, 3]));
  });
});

describe('createPrefixCache', () => {
  it('has nothing to reuse at first', () => {
    expect(createCache().reuse(ids(1, 2, 3))).toBeNull();
  });

  it('returns the states of the shared prefix and leaves out the answer', async () => {
    const cache = createCache();
    // Three prompt tokens, followed by two of the answer.
    await cache.store(ids(1, 2, 3), states(5));
    expect(cache.reuse(ids(1, 2, 9, 9))).toEqual({ length: 2, states: states(2) });
    expect(cache.reuse(ids(1, 2, 3, 4))).toEqual({ length: 3, states: states(3) });
  });

  it('leaves one token to process for a repeated prompt', async () => {
    const cache = createCache();
    await cache.store(ids(1, 2, 3), states(3));
    expect(cache.reuse(ids(1, 2, 3))?.length).toBe(2);
    expect(cache.reuse(ids(1))).toBeNull();
  });

  it('is not changed by what happens to the states it was given or handed out', async () => {
    const cache = createCache();
    const given = states(3);
    await cache.store(ids(1, 2, 3), given);
    for (const { data } of Object.values(given)) (data as Float32Array).fill(-1);
    const first = cache.reuse(ids(1, 2, 3, 4));
    for (const { data } of Object.values(first?.states ?? {})) (data as Float32Array).fill(-1);
    expect(cache.reuse(ids(1, 2, 3, 4))?.states).toEqual(states(3));
  });

  it('shares nothing with a prompt that starts differently', async () => {
    const cache = createCache();
    await cache.store(ids(1, 2, 3), states(3));
    expect(cache.reuse(ids(7, 2, 3))).toBeNull();
  });

  it('replaces the last prompt, and forgets it when cleared', async () => {
    const cache = createCache();
    await cache.store(ids(1, 2, 3), states(3));
    await cache.store(ids(7, 8, 9), states(3));
    expect(cache.reuse(ids(1, 2, 3))).toBeNull();
    expect(cache.reuse(ids(7, 8, 9))?.length).toBe(2);
    cache.clear();
    expect(cache.reuse(ids(7, 8, 9))).toBeNull();
    expect(cache.supported).toBe(true);
  });

  it.each([
    ['has none', {}],
    ['also keeps a rolling state', { ...states(3), 'past_conv.0': tensor(3) }],
    ['only keeps the latest positions', states(2)],
  ])('gives up on a model that %s, until it is reset', async (_name, given) => {
    const cache = createCache();
    await cache.store(ids(1, 2, 3), given);
    expect(cache.supported).toBe(false);
    expect(cache.reuse(ids(1, 2, 3))).toBeNull();
    cache.reset();
    expect(cache.supported).toBe(true);
  });
});
