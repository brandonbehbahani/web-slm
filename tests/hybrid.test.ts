import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebSLM } from '../src/client';
import { EMBEDDING_MODELS, reciprocalRankFusion } from '../src/embeddings';
import { searchKnowledge } from '../src/fallback';
import { cosineSimilarity, createHybridSearch, createWorkerEmbedder } from '../src/hybrid';
import { BRANDON_PORTFOLIO_KNOWLEDGE as pack } from '../src/knowledge/portfolio';
import { indexPack } from '../src/retrieval';
import type { WorkerEvent, WorkerLike, WorkerRequest } from '../src/types';

/** One dimension per topic. A text points at every topic it has a word of. */
const TOPICS = [/hearth|onion|gossip/i, /whizara|teach|children/i, /solidity|contract/i];
const mockEmbedder = () => ({
  embed: vi.fn(async (texts: string[]) =>
    texts.map((text) => TOPICS.map((topic) => (topic.test(text) ? 1 : 0))),
  ),
});

function mockWorkers() {
  const workers: { sent: WorkerRequest[]; emit(data: WorkerEvent): void; crash(): void; terminated: boolean }[] = [];
  const create = (): WorkerLike => {
    const listeners = new Map<string, (event: never) => void>();
    const worker = {
      sent: [] as WorkerRequest[],
      terminated: false,
      emit: (data: WorkerEvent) => listeners.get('message')?.({ data } as never),
      crash: () => listeners.get('error')?.({ preventDefault: () => {} } as never),
    };
    workers.push(worker);
    return {
      postMessage: (message) => void worker.sent.push(message),
      terminate: () => void (worker.terminated = true),
      addEventListener: (type: string, listener: (event: never) => void) => void listeners.set(type, listener),
    };
  };
  return { workers, create };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('reciprocalRankFusion', () => {
  it('adds up 1 / (k + rank)', () => {
    const fused = reciprocalRankFusion([['a', 'b'], ['b', 'c']], 60);
    expect(fused.map(({ id }) => id)).toEqual(['b', 'a', 'c']);
    expect(fused[0]?.score).toBeCloseTo(1 / 62 + 1 / 61);
  });

  it('keeps the order of the first ranking for ties', () => {
    expect(reciprocalRankFusion([['a'], ['b']]).map(({ id }) => id)).toEqual(['a', 'b']);
    expect(reciprocalRankFusion([])).toEqual([]);
  });
});

describe('cosineSimilarity', () => {
  it('compares directions', () => {
    expect(cosineSimilarity([1, 0], [5, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
    expect(cosineSimilarity([1], [1, 1])).toBe(0);
  });
});

describe('createHybridSearch', () => {
  const refine = (question: string, embedder = mockEmbedder()) =>
    createHybridSearch(indexPack(pack), embedder).refine(searchKnowledge(pack, question));

  it('finds an entry that shares no word with the question, and marks it as a guess', async () => {
    const question = 'Somewhere to gossip in private?';
    expect(searchKnowledge(pack, question).ranked).toEqual([]);
    const { ranked, isGuess } = await refine(question);
    expect(ranked[0]?.entry.id).toBe('project-hearth');
    expect(isGuess).toBe(true);
  });

  it('keeps the best match by words first', async () => {
    const { ranked, isGuess } = await refine('Tell me about TidepoolHub, not gossip');
    expect(ranked.map(({ entry }) => entry.id).slice(0, 2)).toEqual(['project-tidepool-hub', 'project-hearth']);
    expect(isGuess).toBe(false);
  });

  it('indexes the pack once', async () => {
    const embedder = mockEmbedder();
    const hybrid = createHybridSearch(indexPack(pack), embedder);
    await hybrid.refine(searchKnowledge(pack, 'gossip'));
    await hybrid.refine(searchKnowledge(pack, 'children'));
    expect(embedder.embed.mock.calls.filter(([texts]) => texts.length > 1)).toHaveLength(1);
  });

  it.each(['Did he teach at Google? Did he work at Google?', 'What does he charge children?', 'hello'])(
    'does not look for something similar to "%s"',
    async (question) => {
      const embedder = mockEmbedder();
      const search = searchKnowledge(pack, question);
      expect(await refine(question, embedder)).toEqual(search);
      expect(embedder.embed).not.toHaveBeenCalled();
    },
  );

  it('uses words alone when the embedder fails, and tries again next time', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const embedder = mockEmbedder();
    embedder.embed.mockRejectedValueOnce(new Error('offline'));
    const hybrid = createHybridSearch(indexPack(pack), embedder);
    expect((await hybrid.refine(searchKnowledge(pack, 'gossip'))).ranked).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    expect((await hybrid.refine(searchKnowledge(pack, 'gossip'))).ranked[0]?.entry.id).toBe('project-hearth');
  });

  it('does not wait long for a model that is still loading', async () => {
    vi.useFakeTimers();
    const hybrid = createHybridSearch(indexPack(pack), { embed: () => new Promise(() => {}) });
    const refined = hybrid.refine(searchKnowledge(pack, 'Tell me about Hearth'));
    await vi.advanceTimersByTimeAsync(150);
    expect((await refined).ranked[0]?.entry.id).toBe('project-hearth');
  });
});

describe('embeddings in the client', () => {
  it.each([undefined, false])('do nothing when they are %s', async (embeddings) => {
    const { workers, create } = mockWorkers();
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    const client = createWebSLM({ workerFactory: create, ...(embeddings === undefined ? {} : { embeddings }) });
    expect((await client.ask('Tell me about Hearth')).citations[0]?.id).toBe('project-hearth');
    expect((await client.ask('Somewhere to gossip in private?')).citations[0]?.id).toBe('contact');
    expect(workers).toHaveLength(0);
    expect(network).not.toHaveBeenCalled();
  });

  it('answer from the pack with a caveat, and never let the model build on a guess', async () => {
    const { workers, create } = mockWorkers();
    const client = createWebSLM({ workerFactory: create, embeddings: mockEmbedder() });
    const loaded = client.preload();
    workers[0]?.emit({ type: 'ready', modelId: 'm', device: 'wasm', dtype: 'int8' });
    await loaded;
    const answer = await client.ask('Somewhere to gossip in private?');
    expect(answer).toMatchObject({ source: 'instant-knowledge' });
    expect(answer.citations[0]?.id).toBe('project-hearth');
    expect(answer.text).toContain("I don't have verified information about “somewhere gossip”");
    expect(workers[0]?.sent.some(({ type }) => type === 'generate')).toBe(false);
    expect(client.getHistory()[0]?.entryIds[0]).toBe('project-hearth');
  });

  it('drop a question that was stopped or replaced during the search', async () => {
    const client = createWebSLM({ embeddings: mockEmbedder() });
    const first = client.ask('Tell me about Hearth');
    const second = client.ask('Tell me about TidepoolHub');
    expect(await first).toMatchObject({ text: '', aborted: true });
    expect((await second).citations[0]?.id).toBe('project-tidepool-hub');
    expect(client.getHistory()).toHaveLength(1);
  });

  it('run the default model in a worker of their own', async () => {
    const { workers, create } = mockWorkers();
    const client = createWebSLM({ workerFactory: create, embeddings: true });
    const answer = client.ask('Tell me about Hearth');
    await vi.waitFor(() => expect(workers).toHaveLength(1));
    const request = workers[0]?.sent[0];
    expect(request).toMatchObject({ type: 'embed', modelId: 'TaylorAI/bge-micro-v2' });
    expect((await answer).citations[0]?.id).toBe('project-hearth');
    client.destroy();
    await vi.waitFor(() => expect(workers[0]?.terminated).toBe(true));
  });

  it('wait for preload() with data saver on', async () => {
    vi.stubGlobal('navigator', { connection: { saveData: true } });
    const { workers, create } = mockWorkers();
    const client = createWebSLM({ workerFactory: create, embeddings: true });
    await client.ask('Tell me about Hearth');
    expect(workers).toHaveLength(0);
    void client.preload();
    await vi.waitFor(() => expect(workers).toHaveLength(2));
  });

  it('list the verified models', () => {
    expect(EMBEDDING_MODELS.map(({ id }) => id)).toEqual(['TaylorAI/bge-micro-v2', 'Xenova/all-MiniLM-L6-v2']);
  });
});

describe('createWorkerEmbedder', () => {
  it('matches replies to requests, and starts over after a crash', async () => {
    const { workers, create } = mockWorkers();
    const embedder = createWorkerEmbedder(create, 'test/embed');
    const [first, second] = [embedder.embed(['a']), embedder.embed(['b'])];
    workers[0]?.emit({ type: 'embeddings', id: '2', vectors: [[2]] });
    workers[0]?.emit({ type: 'embed-error', id: '1', message: 'too long' });
    expect(await second).toEqual([[2]]);
    await expect(first).rejects.toThrow('too long');

    const third = embedder.embed(['c']);
    workers[0]?.crash();
    await expect(third).rejects.toThrow('failed to run');
    void embedder.embed(['d']);
    expect(workers).toHaveLength(2);
  });
});
