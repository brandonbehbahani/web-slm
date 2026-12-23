import { describe, expect, it } from 'vitest';
import { answerFromKnowledge } from '../src/fallback';
import { BRANDON_PORTFOLIO_KNOWLEDGE as pack, buildSystemPrompt } from '../src/knowledge/portfolio';

/**
 * Every URL in the portfolio's src/data/. Anything else would be invented. The demos are the
 * `links.live` of their case studies, which for Idea Forge is still in pull request #4.
 */
const VERIFIED_URLS = new Set([
  'https://brandonbehbahani.github.io/',
  'https://github.com/brandonbehbahani',
  'https://www.linkedin.com/in/brandon-behbahani-1bab9b110/',
  'https://x.com/komron3301',
  'https://github.com/brandonbehbahani/tidepool',
  'https://github.com/brandonbehbahani/hearth',
  'https://github.com/brandonbehbahani/MavinDAO',
  'https://github.com/brandonbehbahani/BreadCrumbMiami',
  'https://brandonbehbahani.github.io/demos/hearth/',
  'https://brandonbehbahani.github.io/demos/place-brush/',
  'https://brandonbehbahani.github.io/demos/ideaforge/',
  'mailto:brandonbehbahani@gmail.com',
  'tel:+17868165919',
]);

describe('BRANDON_PORTFOLIO_KNOWLEDGE', () => {
  it('has unique ids and all required fields', () => {
    const ids = pack.entries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of pack.entries) {
      expect(entry.id).toMatch(/^[a-z0-9-]+$/);
      expect(entry.title.trim()).not.toBe('');
      expect(entry.summary.length).toBeGreaterThan(20);
      expect(entry.aliases?.length).toBeGreaterThan(0);
      expect(entry.links?.length).toBeGreaterThan(0);
    }
    expect(ids).toContain(pack.defaultEntryId);
    expect(ids).toContain(pack.contactEntryId);
  });

  it('only uses verified links, including inside text', () => {
    const inText = JSON.stringify(pack).match(/(?:https?:\/\/|mailto:|tel:)[^\s"')\\]+/g) ?? [];
    expect(inText.length).toBeGreaterThan(0);
    for (const url of inText) expect(VERIFIED_URLS).toContain(url);
  });

  it('covers every project, category and social link', () => {
    const ids = pack.entries.map((entry) => entry.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'project-cafe-shop',
        'project-tidepool-hub',
        'project-hearth',
        'project-place-brush',
        'project-mavindao',
        'project-breadcrumb-miami',
      ]),
    );
    const categories = new Set(pack.entries.map((entry) => entry.category));
    for (const category of ['profile', 'contact', 'availability', 'skills', 'experience', 'education', 'project']) {
      expect(categories).toContain(category);
    }
    const contact = pack.entries.find((entry) => entry.id === 'contact');
    expect(contact?.links?.map((link) => link.label)).toEqual(
      expect.arrayContaining(['Email', 'GitHub', 'LinkedIn', 'X', 'Portfolio']),
    );
  });

  it('links the live demos', () => {
    for (const name of ['Hearth', 'Place Brush', 'Idea Forge']) {
      const path = name.toLowerCase().replace(' ', '-').replace('idea-forge', 'ideaforge');
      const { text } = answerFromKnowledge(pack, `Tell me about ${name}`);
      expect(text).toContain(`[Live demo](https://brandonbehbahani.github.io/demos/${path}/)`);
    }
  });

  it('knows Idea Forge without counting it as published yet', () => {
    for (const question of ['What is Idea Forge?', 'Tell me about IdeaForge', 'Has he built any AI agents?']) {
      const answer = answerFromKnowledge(pack, question);
      expect(answer.citations[0]?.id).toBe('project-ideaforge');
      expect(answer.text).not.toContain("I don't have verified");
    }
    const overview = pack.entries.find((entry) => entry.id === 'projects-overview');
    expect(JSON.stringify(overview)).not.toContain('Idea Forge');
    expect(JSON.stringify(overview)).toContain('MavinDAO');
  });

  it('can answer each of its suggested questions', () => {
    for (const { question } of pack.suggestedQuestions ?? []) {
      expect(answerFromKnowledge(pack, question).text).not.toContain("I don't have verified");
    }
  });
});

describe('buildSystemPrompt', () => {
  const hearth = pack.entries.filter((entry) => entry.id === 'project-hearth');

  it('includes the rules and only the given entries', () => {
    const prompt = buildSystemPrompt(pack, hearth);
    expect(prompt).toContain('add nothing else');
    expect(prompt).toContain('Hearth');
    expect(prompt).not.toContain('TidepoolHub');
  });

  it('falls back to the default entry', () => {
    expect(buildSystemPrompt(pack, [])).toContain('About Brandon Behbahani');
  });
});
