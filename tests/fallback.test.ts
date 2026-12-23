import { describe, expect, it } from 'vitest';
import { answerFromKnowledge, retrieveKnowledge } from '../src/fallback';
import { BRANDON_PORTFOLIO_KNOWLEDGE as pack } from '../src/knowledge/portfolio';
import type { KnowledgePack } from '../src/types';

const topId = (query: string): string | undefined => retrieveKnowledge(pack, query, 1)[0]?.entry.id;

describe('retrieveKnowledge', () => {
  it.each([
    ['What AWS experience does Brandon have?', 'skills-aws'],
    ['What AWS and cloud experience does Brandon have?', 'skills-aws'],
    ['Tell me about Hearth', 'project-hearth'],
    ['Tell me about TidepoolHub', 'project-tidepool-hub'],
    ['what is tidepool?', 'project-tidepool-hub'],
    ['Tell me about the Café Shop project', 'project-cafe-shop'],
    ['cafe shop', 'project-cafe-shop'],
    ['What is Place Brush?', 'project-place-brush'],
    ['Explain MavinDAO', 'project-mavindao'],
    ['How does BreadCrumbMiami work?', 'project-breadcrumb-miami'],
    ['What projects has he built?', 'projects-overview'],
    ['Show me his top projects', 'projects-overview'],
    ['How can I contact Brandon?', 'contact'],
    ["What's his email?", 'contact'],
    ['Is he on LinkedIn?', 'contact'],
    ['Is Brandon available for hire?', 'availability'],
    ['Where is he based?', 'location'],
    ['Does he know Solidity?', 'skills-web3'],
    ['Does he have IT experience?', 'skills-it'],
    ['What is his work experience?', 'experience-overview'],
    ['Did he work on election systems?', 'experience-elections'],
    ['Where did he go to college?', 'education-mdc'],
    ['Is Brandon AWS certified?', 'education-mdc'],
    ['What are his skills?', 'skills-overview'],
    ['Who is Brandon Behbahani?', 'profile'],
  ])('ranks the right entry first for "%s"', (query, expected) => {
    expect(topId(query)).toBe(expected);
  });

  it('returns at most topK entries in descending score order', () => {
    const results = retrieveKnowledge(pack, 'solidity smart contract projects', 4);
    expect(results.length).toBeGreaterThan(1);
    expect(results.length).toBeLessThanOrEqual(4);
    const scores = results.map(({ score }) => score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(retrieveKnowledge(pack, 'projects', 0)).toEqual([]);
  });

  it('ignores stop words and the name of the subject', () => {
    expect(retrieveKnowledge(pack, 'what about the Brandon')).toEqual([]);
  });

  it('works with a different pack', () => {
    const other: KnowledgePack = {
      id: 'bakery',
      version: '1',
      subject: { name: 'Corner Bakery' },
      description: 'Test pack',
      defaultEntryId: 'about',
      entries: [
        { id: 'about', category: 'profile', title: 'About', summary: 'A bakery.' },
        { id: 'hours', category: 'info', title: 'Opening hours', summary: 'Open 8 to 5.' },
      ],
    };
    expect(answerFromKnowledge(other, 'What are your opening hours?').text).toContain('8 to 5');
    expect(answerFromKnowledge(other, 'Do you sell bicycles?').text).toContain('Corner Bakery');
  });
});

describe('answerFromKnowledge', () => {
  it('tags the source and cites the entry', () => {
    const answer = answerFromKnowledge(pack, 'Tell me about Hearth');
    expect(answer).toMatchObject({ source: 'instant-knowledge', device: 'fallback' });
    expect(answer.citations[0]).toEqual({
      id: 'project-hearth',
      title: 'Hearth — Encrypted Tor Onion Messaging Server',
      url: 'https://github.com/brandonbehbahani/hearth',
    });
    expect(answer.text).toContain('Rust');
    expect(answer.text).toContain('Ed25519');
  });

  it('gives verified contact details', () => {
    const { text } = answerFromKnowledge(pack, 'How can I contact Brandon?');
    expect(text).toContain('brandonbehbahani@gmail.com');
    expect(text).toContain('(786) 816-5919');
    expect(text).toContain('https://github.com/brandonbehbahani');
  });

  it('answers availability', () => {
    const { text } = answerFromKnowledge(pack, 'Is Brandon available for hire?');
    expect(text).toContain('open to Software Developer & IT Specialist roles');
  });

  it('lists every project', () => {
    const { text } = answerFromKnowledge(pack, 'What projects has he built?');
    for (const name of ['Café Shop', 'TidepoolHub', 'Hearth', 'Place Brush', 'MavinDAO', 'BreadCrumbMiami']) {
      expect(text).toContain(name);
    }
  });

  it('introduces the subject for greetings and empty questions', () => {
    for (const query of ['hello', 'Who is he?', '']) {
      expect(answerFromKnowledge(pack, query).citations[0]?.id).toBe('profile');
    }
  });

  it.each(['What is the capital of France?', 'What is the weather in Miami?', 'asdf qwerty', '???!'])(
    'does not make up an answer for "%s"',
    (query) => {
      const { text, citations } = answerFromKnowledge(pack, query);
      if (query === '???!') {
        expect(citations[0]?.id).toBe('profile');
        return;
      }
      expect(text).toContain("I don't have verified information about that");
      expect(citations.map(({ id }) => id)).toEqual(['contact']);
    },
  );

  it('says so when part of the question is not covered', () => {
    const { text } = answerFromKnowledge(pack, 'Does he have Kubernetes experience?');
    expect(text).toContain("I don't have verified information about “kubernetes”");
  });

  it('responds within 5 ms once the pack is indexed', () => {
    answerFromKnowledge(pack, 'warm up');
    const runs = Array.from(
      { length: 50 },
      () => answerFromKnowledge(pack, 'What AWS experience does Brandon have?').latencyMs,
    ).sort((a, b) => a - b);
    expect(runs[25]).toBeLessThan(5);
  });
});
