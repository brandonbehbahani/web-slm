import { describe, expect, it } from 'vitest';
import { answerFromKnowledge, retrieveKnowledge } from '../src/fallback';
import { BRANDON_PORTFOLIO_KNOWLEDGE as pack } from '../src/knowledge/portfolio';
import { editDistance, maxEdits } from '../src/retrieval';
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

describe('typos', () => {
  it.each([
    ['hearht', 'hearth', 1],
    ['solitidy', 'solidity', 2],
    ['tidepolhub', 'tidepoolhub', 1],
    ['plase', 'place', 1],
    ['same', 'same', 0],
    ['', 'abc', 3],
    ['kitten', 'sitting', 3],
  ])('counts the edits from "%s" to "%s"', (a, b, expected) => {
    expect(editDistance(a, b)).toBe(expected);
    expect(editDistance(b, a)).toBe(expected);
  });

  it('gives up once a distance is over the limit', () => {
    expect(editDistance('solidity', 'elections', 2)).toBe(3);
    expect(editDistance('abc', 'abcdefgh', 1)).toBe(2);
  });

  it.each([[3, 0], [4, 1], [5, 1], [6, 2], [12, 2]])('allows a word of %i letters %i edits', (length, edits) => {
    expect(maxEdits(length)).toBe(edits);
  });

  it.each([
    ['What AWS experiance does he have?', 'skills-aws'],
    ['Is he avalable for hire?', 'availability'],
    ['Does he know javscript?', 'skills-fullstack'],
    ['Brandn Behbahni skills', 'skills-overview'],
    ['Tell me about MavniDAO', 'project-mavindao'],
  ])('finds the entry for "%s" without a caveat', (query, expected) => {
    expect(topId(query)).toBe(expected);
    expect(answerFromKnowledge(pack, query).text).not.toContain("I don't have verified");
  });

  // Each is an edit or two away from a word of the pack: critical, live, hire, crime, instructor.
  it.each(['Is he a criminal?', 'Does he love cats?', 'Is he here?', 'Did he commit a crime?', 'Any instructions?'])(
    'does not mistake the real words in "%s" for typos',
    (query) => expect(topId(query)).toBeUndefined(),
  );

  it('leaves codes and numbers alone', () => {
    expect(topId('CTS2960')).toBe('education-mdc');
    expect(topId('CTS2961')).toBeUndefined();
  });
});

describe('synonyms', () => {
  it.each([
    ['Can I see his resume/CV?', 'experience-overview'],
    ['Show me his curriculum vitae', 'experience-overview'],
    ['Where did he go to uni?', 'education-mdc'],
    ['What are his qualifications?', 'education-mdc'],
    ['How do I get hold of him?', 'contact'],
    ['What is his telephone number?', 'contact'],
    ['What tech does he use?', 'skills-overview'],
    ['Does he do tech support?', 'skills-it'],
    ['Is he looking for a new position?', 'availability'],
    ['What is his experience with React?', 'skills-fullstack'],
  ])('understands "%s" without a caveat', (query, expected) => {
    expect(topId(query)).toBe(expected);
    expect(answerFromKnowledge(pack, query).text).not.toContain("I don't have verified");
  });

  it.each(['see', 'show me', 'find', 'look at', 'check', 'share', 'please give me', 'could I get', 'I would like'])(
    'does not report "%s" as unverified',
    (filler) => {
      expect(answerFromKnowledge(pack, `${filler} his resume`).text).not.toContain("I don't have verified");
    },
  );

  it.each(['rates', 'fees', 'pricing'])('says that freelance %s are not covered', (word) => {
    const { text, citations } = answerFromKnowledge(pack, `What are his freelance ${word}?`);
    expect(citations[0]?.id).toBe('experience-freelance');
    expect(text).toContain(`I don't have verified information about “${word}”`);
  });

  it('does not take "pricing math" for what he charges, but still finds it in its project', () => {
    expect(topId('What is his pricing?')).toBeUndefined();
    const { text, citations } = answerFromKnowledge(pack, 'What pricing math does TidepoolHub use?');
    expect(citations[0]?.id).toBe('project-tidepool-hub');
    expect(text).not.toContain("I don't have verified");
  });

  it('only uses "who is" for a question that says nothing else', () => {
    expect(topId('Who is Brandon?')).toBe('profile');
    expect(topId('Who is the president of France?')).toBeUndefined();
  });
});

describe('employers', () => {
  it.each([
    'Did he work at Google?',
    'Has he worked for Google?',
    'Was he employed by Google?',
    'Did he have a job at Google?',
    'Was he an engineer at Uber?',
    'Did he work at AWS?',
    'Did he work full time at Amazon Web Services?',
    // "Miami" is part of an employer, but this is another one.
    'Did he work at Miami Herald?',
  ])('finds nothing for "%s"', (query) => {
    expect(topId(query)).toBeUndefined();
    expect(answerFromKnowledge(pack, query).text).toContain("I don't have verified information about that");
  });

  it.each([
    ['Did he work at Whizara?', 'experience-whizara'],
    ['Did he work at Gol Pumps Inc?', 'experience-gol-pumps'],
    ['Did he work for the elections department?', 'experience-elections'],
    ['Was he employed by Miami-Dade County?', 'experience-elections'],
  ])('finds the real employer in "%s"', (query, expected) => {
    expect(topId(query)).toBe(expected);
    expect(answerFromKnowledge(pack, query).text).not.toContain("I don't have verified");
  });

  it('tells known and unknown employers in one question apart', () => {
    const { text, citations } = answerFromKnowledge(pack, 'Did he work at Microsoft or Whizara?');
    expect(citations[0]?.id).toBe('experience-whizara');
    expect(text).toContain('“microsoft”');
  });

  it('still finds the project that uses the Google Maps API', () => {
    const ids = retrieveKnowledge(pack, 'Which project uses Google Maps?', 5).map(({ entry }) => entry.id);
    expect(ids).toContain('project-breadcrumb-miami');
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
