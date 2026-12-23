import type { AskResponse, Citation, KnowledgeEntry, KnowledgePack, ScoredKnowledge } from './types';

/**
 * Instant answers from a knowledge pack: lexical scoring plus templated output.
 * No model and no network, so it can only ever repeat what the pack says.
 */

const STOP_WORDS = new Set(
  (
    'a an and any anything are as at be been can could did do does doing for from get give go got had has have he her ' +
    'hello hey hi him his how i if in into is it its know let like may me more most much my of ok okay on or our please ' +
    'say she should show so some something tell than thank thanks that the their them then there these they this those to ' +
    'up us use used using very want was we were what when where which who whom whose why will with would you your about ' +
    'also just am but by not no yes'
  ).split(' '),
);

const FIELD_WEIGHT = { alias: 5, title: 4, tag: 3, summary: 1.5, body: 1 } as const;
/** Per word of the longest alias found in the question, so specific phrases win. */
const ALIAS_PHRASE_BONUS = 8;
/** Share of the question's (weighted) words that must match when no alias does. */
const MIN_COVERAGE = 0.5;
/** Entries scoring below this share of the best match are treated as noise. */
const RELATED_RATIO = 0.55;

/** Longest question that is searched, shown and given to the model. */
export const MAX_QUESTION_LENGTH = 2_000;
const MAX_REPEATED_WORDS = 8;
const MAX_REPEATED_WORD_LENGTH = 40;

/**
 * Shortens an oversized question to its start and end, where the actual question usually is.
 * The work after this is bounded, whatever was pasted.
 */
export function limitQuestion(question: string): string {
  if (question.length <= MAX_QUESTION_LENGTH) return question;
  const separator = ' … ';
  const half = (MAX_QUESTION_LENGTH - separator.length) / 2;
  // Words cut in half would look like unknown words.
  const start = question.slice(0, half).replace(/\s\S*$/, '');
  const end = question.slice(-half).replace(/^\S*\s/, '');
  return `${start}${separator}${end}`;
}

/** Lowercases, strips accents ("Café" -> "cafe") and turns punctuation into spaces. */
function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’]s\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Light plural folding: enough to match "contracts" with "contract", nothing cleverer. */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !/(ss|us|is|ws)$/.test(word)) return word.slice(0, -1);
  return word;
}

const words = (text: string): string[] => normalize(text).split(' ').filter(Boolean);
const stems = (text: string): string[] => words(text).map(stem);

interface IndexedEntry {
  entry: KnowledgeEntry;
  /** Best field weight per term. */
  terms: Map<string, number>;
  /** Aliases as space-padded stem phrases, for whole-word containment checks. */
  phrases: { text: string; length: number }[];
}

interface PackIndex {
  entries: IndexedEntry[];
  documentFrequency: Map<string, number>;
  subjectTerms: Set<string>;
}

const indexCache = new WeakMap<KnowledgePack, PackIndex>();

function indexPack(pack: KnowledgePack): PackIndex {
  const cached = indexCache.get(pack);
  if (cached) return cached;

  const documentFrequency = new Map<string, number>();
  const entries = pack.entries.map((entry): IndexedEntry => {
    const terms = new Map<string, number>();
    const add = (texts: readonly string[], weight: number): void => {
      for (const text of texts) {
        for (const term of stems(text)) terms.set(term, Math.max(terms.get(term) ?? 0, weight));
      }
    };
    add(entry.aliases ?? [], FIELD_WEIGHT.alias);
    add([entry.title], FIELD_WEIGHT.title);
    add(entry.tags ?? [], FIELD_WEIGHT.tag);
    add([entry.summary], FIELD_WEIGHT.summary);
    add([...(entry.details ?? []), ...(entry.context ?? [])], FIELD_WEIGHT.body);

    for (const term of terms.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
    const phrases = (entry.aliases ?? []).map((alias) => {
      const parts = stems(alias);
      return { text: ` ${parts.join(' ')} `, length: parts.length };
    });
    return { entry, terms, phrases };
  });

  const subjectTerms = new Set(
    [pack.subject.name, ...(pack.subject.aliases ?? [])].flatMap((name) => stems(name)),
  );
  const index = { entries, documentFrequency, subjectTerms };
  indexCache.set(pack, index);
  return index;
}

/** Searchable words: no stop words and not the subject's own name. */
function queryTerms(index: PackIndex, query: string): string[] {
  const terms = words(query)
    .filter((word) => !STOP_WORDS.has(word))
    .map(stem)
    .filter((term) => !index.subjectTerms.has(term));
  // "it" is a stop word, but upper-case "IT" is a field of work.
  if (/\bIT\b/.test(query) && /[a-z]/.test(query)) terms.push('it');
  return [...new Set(terms)];
}

function rank(index: PackIndex, query: string): ScoredKnowledge[] {
  const terms = queryTerms(index, query);
  const phrase = ` ${stems(query).join(' ')} `;
  const count = index.entries.length;
  const idf = (term: string): number =>
    Math.log(1 + count / (1 + (index.documentFrequency.get(term) ?? 0)));
  const totalWeight = terms.reduce((sum, term) => sum + idf(term), 0);

  const ranked: ScoredKnowledge[] = [];
  for (const { entry, terms: entryTerms, phrases } of index.entries) {
    let score = 0;
    let matchedWeight = 0;
    for (const term of terms) {
      const weight = entryTerms.get(term);
      if (weight === undefined) continue;
      score += weight * idf(term);
      matchedWeight += idf(term);
    }

    let aliasLength = 0;
    for (const { text, length } of phrases) {
      if (length > aliasLength && phrase.includes(text)) aliasLength = length;
    }
    score += aliasLength * ALIAS_PHRASE_BONUS;

    const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
    if (aliasLength > 0 || (score > 0 && coverage >= MIN_COVERAGE)) ranked.push({ entry, score });
  }
  // Sort is stable, so ties keep pack order.
  ranked.sort((a, b) => b.score - a.score);
  const cutoff = (ranked[0]?.score ?? 0) * RELATED_RATIO;
  return ranked.filter(({ score }) => score >= cutoff);
}

/** Relevant entries, highest score first. Empty when nothing matches well enough. */
export function retrieveKnowledge(pack: KnowledgePack, query: string, topK = 3): ScoredKnowledge[] {
  return rank(indexPack(pack), limitQuestion(query)).slice(0, Math.max(0, topK));
}

export function toCitation(entry: KnowledgeEntry): Citation {
  const url = entry.links?.[0]?.href;
  return { id: entry.id, title: entry.title, ...(url ? { url } : {}) };
}

function renderEntry(entry: KnowledgeEntry): string {
  const blocks = [entry.summary];
  if (entry.details?.length) blocks.push(entry.details.map((detail) => `- ${detail}`).join('\n'));
  if (entry.links?.length) {
    blocks.push(entry.links.map((link) => `[${link.label}](${link.href})`).join(' · '));
  }
  return blocks.join('\n\n');
}

function renderUnknown(pack: KnowledgePack, contact: KnowledgeEntry | undefined): string {
  const blocks = [`I don't have verified information about that for ${pack.subject.name}.`];
  if (pack.suggestedQuestions?.length) {
    const list = pack.suggestedQuestions.map(({ question }) => `- ${question}`).join('\n');
    blocks.push(`Here are some questions I can answer:\n${list}`);
  }
  if (contact) blocks.push(`For anything else: ${contact.summary}`);
  return blocks.join('\n\n');
}

/** The visitor's own spelling of the unknown words, capped so a pasted text is not echoed. */
function quoteUnknown(query: string, unknown: ReadonlySet<string>): string {
  const found = [...new Set(words(query).filter((word) => unknown.has(stem(word))))];
  const quoted = found
    .slice(0, MAX_REPEATED_WORDS)
    .map((word) =>
      word.length > MAX_REPEATED_WORD_LENGTH ? `${word.slice(0, MAX_REPEATED_WORD_LENGTH)}…` : word,
    );
  return `${quoted.join(' ')}${found.length > MAX_REPEATED_WORDS ? ' …' : ''}`;
}

/** Answers from the pack alone. Synchronous, and never throws for a valid pack. */
export function answerFromKnowledge(pack: KnowledgePack, query: string): AskResponse {
  const startedAt = performance.now();
  const respond = (text: string, cited: KnowledgeEntry[]): AskResponse => ({
    question: query,
    text,
    source: 'instant-knowledge',
    device: 'fallback',
    tier: 'instant-knowledge',
    latencyMs: performance.now() - startedAt,
    citations: cited.map(toCitation),
  });

  const index = indexPack(pack);
  const limited = limitQuestion(query);
  const terms = queryTerms(index, limited);
  const ranked = rank(index, limited);
  const best = ranked[0];

  if (!best) {
    const find = (id: string | undefined): KnowledgeEntry | undefined =>
      pack.entries.find((entry) => entry.id === id);
    // A greeting or "who is Brandon?" leaves no terms: introduce the subject.
    const intro = terms.length === 0 ? find(pack.defaultEntryId) : undefined;
    if (intro) return respond(renderEntry(intro), [intro]);
    const contact = find(pack.contactEntryId);
    return respond(renderUnknown(pack, contact), contact ? [contact] : []);
  }

  const cited = [best.entry];
  const blocks: string[] = [];

  // "Kubernetes experience" matches the experience entry, but the pack never mentions
  // Kubernetes. Say so instead of letting a general answer imply otherwise.
  const unknown = new Set(terms.filter((term) => !index.documentFrequency.has(term)));
  if (unknown.size > 0) {
    const quoted = quoteUnknown(limited, unknown);
    blocks.push(`I don't have verified information about “${quoted}”, but this may help:`);
  }
  blocks.push(renderEntry(best.entry));

  const related = ranked[1];
  if (related) {
    cited.push(related.entry);
    blocks.push(`**Related:** ${related.entry.title}`);
  }
  return respond(blocks.join('\n\n'), cited);
}
