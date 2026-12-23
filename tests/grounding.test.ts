import { describe, expect, it } from 'vitest';
import { findUnsupportedDetails } from '../src/grounding';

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
