import { describe, expect, it } from 'vitest';
import { createGroundingCheck, findUnsupportedDetails } from '../src/grounding';
import { BRANDON_PORTFOLIO_KNOWLEDGE as pack, formatFacts } from '../src/knowledge/portfolio';

const SOURCES = 'Verified by 23 Foundry tests (2026). Email a.b@example.com, see https://x.com/abc or @abc.';

describe('findUnsupportedDetails', () => {
  it('accepts details from the sources, whatever the case or punctuation', () => {
    expect(findUnsupportedDetails('It has 23 tests, from 2026. Mail A.B@example.com.', SOURCES)).toEqual([]);
    expect(findUnsupportedDetails('See https://x.com/abc, or @abc!', SOURCES)).toEqual([]);
  });

  it('ignores list numbers and plain wording', () => {
    expect(findUnsupportedDetails('1. Fast\n2. Safe', SOURCES)).toEqual([]);
  });

  it('reports invented links, addresses, handles and numbers', () => {
    expect(
      findUnsupportedDetails('https://evil.test c@d.io @someone 450 users in 2019, 2019', SOURCES),
    ).toEqual(['https://evil.test', 'c@d.io', '@someone', '450', '2019']);
  });
});

describe('values and names', () => {
  const FACTS =
    'TidepoolHub (2026) uses OpenZeppelin v5 and Solidity 0.8.20. Place Brush runs on Next.js. ' +
    'Since Jun 2025 at Whizara. It stores 1,000 notes for a 5-person team at the Café Shop.';

  it.each([
    'TidepoolHub, released in 2026, uses Solidity v0.8.20.',
    'Tidepool Hub and PlaceBrush are projects.',
    'He joined Whizara in June 2025.',
    'It stores 1000 notes.',
    'The Cafe Shop had a team of 5.',
    'Unlike others, Place Brush runs on next.js!',
    'Projects:\n1. TidepoolHub\n2) Place Brush\n**3.** Whizara',
    'Yes. I can say that he works at Whizara.',
  ])('accepts "%s"', (answer) => {
    expect(findUnsupportedDetails(answer, FACTS)).toEqual([]);
  });

  it.each([
    ['He has 5.5 years of experience', ['5.5']],
    ['OpenZeppelin v6', ['v6']],
    ['It has 20 users and 25 stars', ['20', '25']],
    ['He worked at Goldman Sachs', ['goldman', 'sachs']],
    ['OpenAI hired him', ['openai']],
    ['He knows ERC721', ['erc721']],
    ['He left in July 2025', ['july']],
    ['Write to @tidepool, see WWW.Evil.test/a.', ['@tidepool', 'www.evil.test/a']],
    ['He knows people, e.g. Satoshi', ['satoshi']],
  ])('reports what is invented in "%s"', (answer, details) => {
    expect(findUnsupportedDetails(answer, FACTS)).toEqual(details);
  });

  it('accepts every fact of every entry, repeated word for word', () => {
    for (const entry of pack.entries) {
      const facts = formatFacts([entry]);
      const check = createGroundingCheck(facts);
      for (const line of facts.split('\n')) {
        expect(check.findUnsupported(line.replace(/^- /, ''))).toEqual([]);
        expect(check.verifiedPrefix(`${line}\n`)).toBe(`${line}\n`);
      }
    }
  });
});

describe('verifiedPrefix', () => {
  const check = createGroundingCheck(SOURCES);

  it.each([
    ['It has 23', 'It has '],
    ['It has 23 ', 'It has 23 '],
    ['It has 24 tests', 'It has '],
    ['See https://x.com/ab', 'See '],
    ['See [here](https://evil.test) now', 'See '],
    ['It costs $90 ', 'It costs '],
    ['A plain sentence.', 'A plain sentence.'],
    ['', ''],
  ])('shows "%s" up to "%s"', (text, expected) => {
    expect(check.verifiedPrefix(text)).toBe(expected);
  });
});
