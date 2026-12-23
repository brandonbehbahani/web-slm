import { describe, expect, it } from 'vitest';
import { createWebSLM } from '../src/client';
import { answerFromKnowledge, retrieveKnowledge } from '../src/fallback';
import { BRANDON_PORTFOLIO_KNOWLEDGE as pack } from '../src/knowledge/portfolio';
import { createConversationMemory } from '../src/memory';
import type { KnowledgePack } from '../src/types';

/** Asks everything in one conversation and returns the last answer. */
function converse(...questions: string[]) {
  const memory = createConversationMemory(pack);
  const answers = questions.map((question) => answerFromKnowledge(pack, question, memory));
  const last = answers.at(-1);
  if (!last) throw new Error('Nothing was asked');
  return { id: last.citations[0]?.id, resolved: last.resolvedQuestion, text: last.text, memory };
}

describe('pronouns', () => {
  it.each([
    ['Tell me about Hearth', 'What is it built with?', 'project-hearth', 'What is Hearth built with?'],
    ['What is TidepoolHub?', 'How many tests does it have?', 'project-tidepool-hub', 'How many tests does TidepoolHub have?'],
    ['Explain MavinDAO', 'When was it built?', 'project-mavindao', 'When was MavinDAO built?'],
    ['Tell me about Hearth', "What is its stack?", 'project-hearth', "What is Hearth's stack?"],
    ['Tell me about Hearth', 'How does that work?', 'project-hearth', 'How does Hearth work?'],
    ['Tell me about Hearth', 'When did he start this project?', 'project-hearth', 'When did he start Hearth?'],
    ['Tell me about Hearth', 'What does the app do?', 'project-hearth', 'What does Hearth do?'],
    ['Did he work at Whizara?', 'What did he do at that job?', 'experience-whizara', 'What did he do at Whizara?'],
    ['Tell me about Hearth', 'Tell me more', 'project-hearth', 'Tell me more about Hearth'],
    // The typo is corrected before the topic is remembered.
    ['Tell me about Hearht', 'What is it built with?', 'project-hearth', 'What is Hearth built with?'],
  ])('after "%s", "%s" is about %s', (first, second, id, resolved) => {
    expect(converse(first, second)).toMatchObject({ id, resolved });
  });

  it('keeps the topic over questions about the person and questions without an answer', () => {
    const { id } = converse('Tell me about Hearth', 'Is he available?', 'What is his salary?', 'What is it built with?');
    expect(id).toBe('project-hearth');
  });

  it('follows the topic when it changes', () => {
    expect(converse('Tell me about Hearth', 'What about MavinDAO?', 'When was it built?').id).toBe('project-mavindao');
  });

  it.each([
    ['Is it possible to hire him?', 'availability'],
    ['Does he have IT experience?', 'skills-it'],
    ['does he have it experience?', 'skills-it'],
    ['Tell me about TidepoolHub. Is it tested?', 'project-tidepool-hub'],
    ['What is his email?', 'contact'],
  ])('does not turn "%s" into a question about the last topic', (question, id) => {
    const { id: found, resolved } = converse('Tell me about Hearth', question);
    expect(found).toBe(id);
    expect(resolved).toBeUndefined();
  });

  it('says so when a follow-up asks something the pack does not cover', () => {
    const { id, text } = converse('Tell me about Hearth', 'What does it cost?');
    expect(id).toBe('project-hearth');
    expect(text).toContain("I don't have verified information about “cost”");
  });
});

describe('lists', () => {
  const PROJECTS = 'What projects has he built?';

  it.each([
    ['Tell me about the first one', 'project-cafe-shop'],
    ['Tell me more about the second one', 'project-tidepool-hub'],
    ['And the third?', 'project-hearth'],
    ['the 4th project', 'project-place-brush'],
    ['Tell me about number 5', 'project-mavindao'],
    ['What is #2?', 'project-tidepool-hub'],
    ['What about the last one?', 'project-breadcrumb-miami'],
  ])('after the projects, "%s" is %s', (question, id) => {
    expect(converse(PROJECTS, question).id).toBe(id);
  });

  it.each([
    ['What is his work experience?', 'Tell me about the third one', 'experience-gol-pumps'],
    ['What is his work experience?', 'What about the second job?', 'experience-elections'],
    ['What are his skills?', 'Tell me about the second one', 'skills-aws'],
  ])('works for other lists: "%s", "%s"', (first, second, id) => {
    expect(converse(first, second).id).toBe(id);
  });

  it('remembers the list while its items are discussed', () => {
    const { id } = converse(PROJECTS, 'the first one', 'What is it built with?', 'And the second one?');
    expect(id).toBe('project-tidepool-hub');
  });

  it.each(['the ninth one', 'the second job', 'the second programming language'])(
    'does not guess what "%s" is',
    (question) => expect(converse(PROJECTS, question).resolved).toBeUndefined(),
  );

  it('takes "they" for the list, unless it is about a person', () => {
    expect(converse(PROJECTS, 'Are they open source?').id).toBe('projects-overview');
    expect(converse(PROJECTS, 'Are they available for hire?').id).toBe('availability');
  });
});

describe('createConversationMemory', () => {
  it('is only read by retrieveKnowledge, and extended by answerFromKnowledge', () => {
    const memory = createConversationMemory(pack);
    answerFromKnowledge(pack, 'Tell me about Hearth', memory);
    expect(retrieveKnowledge(pack, 'What is it built with?', 1, memory)[0]?.entry.id).toBe('project-hearth');
    expect(memory.turns).toHaveLength(1);
    expect(memory.turns[0]).toMatchObject({ question: 'Tell me about Hearth', entryIds: ['project-hearth'] });
  });

  it('forgets old turns, and everything when cleared', () => {
    const memory = createConversationMemory(pack);
    for (let turn = 0; turn < 50; turn += 1) answerFromKnowledge(pack, 'Tell me about Hearth', memory);
    expect(memory.turns.length).toBeLessThan(10);
    memory.clear();
    expect(memory.turns).toEqual([]);
    expect(memory.resolve('What is it?')).toEqual({ question: 'What is it?' });
  });

  it('works with another pack', () => {
    const bakery: KnowledgePack = {
      id: 'bakery',
      version: '1',
      subject: { name: 'Corner Bakery' },
      description: 'Test pack',
      defaultEntryId: 'about',
      entries: [
        { id: 'about', category: 'profile', title: 'About', summary: 'A bakery.' },
        {
          id: 'cakes', category: 'cake', title: 'Our cakes', summary: 'Two cakes.',
          details: ['**Opera** — coffee', '**Sacher** — chocolate'], aliases: ['cakes'],
        },
        { id: 'opera', category: 'cake', title: 'Opera', summary: 'Contains almonds.' },
        { id: 'sacher', category: 'cake', title: 'Sacher', summary: 'Contains apricot jam.' },
      ],
    };
    const memory = createConversationMemory(bakery);
    answerFromKnowledge(bakery, 'Which cakes do you have?', memory);
    expect(answerFromKnowledge(bakery, 'What is in the second one?', memory).text).toContain('apricot');
    expect(answerFromKnowledge(bakery, 'Does it contain almonds?', memory).citations[0]?.id).toBe('sacher');
  });
});

describe('client history', () => {
  it('is kept by ask() and reported', async () => {
    const client = createWebSLM();
    await client.ask('What projects has he built?');
    const answer = await client.ask('Tell me more about the second one');
    expect(answer).toMatchObject({
      question: 'Tell me more about the second one',
      resolvedQuestion: 'Tell me more about TidepoolHub',
    });
    expect(client.getHistory().map(({ resolvedQuestion }) => resolvedQuestion)).toEqual([
      'What projects has he built?',
      'Tell me more about TidepoolHub',
    ]);
  });

  it('is forgotten by clearHistory()', async () => {
    const client = createWebSLM();
    await client.ask('Tell me about Hearth');
    client.clearHistory();
    expect(client.getHistory()).toEqual([]);
    const answer = await client.ask('What is it built with?');
    expect(answer.citations[0]?.id).toBe('projects-overview');
    expect(answer.resolvedQuestion).toBeUndefined();
  });

  it('is separate for every client, and ignores empty questions', async () => {
    const [first, second] = [createWebSLM(), createWebSLM()];
    await first.ask('Tell me about Hearth');
    await first.ask('  ');
    expect(first.getHistory()).toHaveLength(1);
    expect(second.getHistory()).toEqual([]);
  });
});
