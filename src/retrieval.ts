import { stripControlTokens } from './prompt';
import type { KnowledgeEntry, KnowledgePack, ScoredKnowledge } from './types';

/**
 * Finds the entries of a pack that a question is about: BM25 over weighted fields, after typos
 * and synonyms have been mapped to words the pack uses. Synchronous and free of any model.
 */

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(
  (
    'a an and any anything are as at be been can could did do does doing for from get give go got had has have he her ' +
    'hello hey hi him his how i if in into is it its know let like may me more most much my of ok okay on or our please ' +
    'say she should show so some something tell than thank thanks that the their them then there these they this those to ' +
    'up us use used using very want was we were what when where which who whom whose why will with would you your about ' +
    'also just am but by not no yes ' +
    // Fillers around a question. Reporting "see" as unverified would only confuse.
    'see find hold share look check need display view describe explain many long one ones new ever still detail details ' +
    'info information further uses attend attended possible'
  ).split(' '),
);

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
/** Padded with spaces, so that `includes` only finds whole words. */
const toPhrase = (parts: readonly string[]): string => ` ${parts.join(' ')} `;

/** Longest question that is searched, shown and given to the model. */
export const MAX_QUESTION_LENGTH = 2_000;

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

// ---------------------------------------------------------------------------
// Synonyms
// ---------------------------------------------------------------------------

/**
 * Different words for one thing. They only replace a word the pack does not use as a topic, so
 * the wording of the pack always comes first.
 */
const SYNONYMS = [
  ['resume', 'cv', 'curriculum vitae'],
  ['university', 'college', 'school', 'uni', 'alma mater'],
  [
    'contact', 'reach', 'get in touch', 'get hold of', 'get a hold of', 'get ahold of', 'reach out to',
    'reach out', 'touch base',
  ],
  ['technologies', 'tech', 'stack', 'tech stack', 'tooling', 'toolkit', 'toolset'],
  ['phone', 'telephone', 'cell phone', 'cellphone', 'mobile number'],
  ['email', 'e mail', 'mail'],
  ['job', 'employment', 'position', 'vacancy', 'gig'],
  ['certification', 'certificate', 'credentials', 'qualifications', 'accreditation'],
  ['skills', 'abilities', 'competencies', 'proficiencies'],
  ['programming', 'coding'],
  ['developer', 'programmer', 'coder'],
  ['database', 'db'],
  ['javascript', 'js'],
  ['typescript', 'ts'],
  ['rates', 'pricing', 'price', 'fees', 'cost', 'charge', 'salary', 'compensation', 'budget', 'quote'],
].map((group) => group.map(stems));

/** The last group. A passing mention of "pricing math" says nothing about what somebody charges. */
const MONEY_TERMS = new Set(SYNONYMS.at(-1)?.flat());

/** Phrases by their first word, longest first. */
const SYNONYM_PHRASES = new Map<string, { parts: string[]; group: string[][] }[]>();
for (const group of SYNONYMS) {
  for (const parts of group) {
    const first = parts[0] ?? '';
    const sameStart = SYNONYM_PHRASES.get(first) ?? [];
    sameStart.push({ parts, group });
    sameStart.sort((a, b) => b.parts.length - a.parts.length);
    SYNONYM_PHRASES.set(first, sameStart);
  }
}

// ---------------------------------------------------------------------------
// Typos
// ---------------------------------------------------------------------------

/**
 * Damerau-Levenshtein distance (optimal string alignment), where swapping two neighbours counts
 * as one edit. Returns `max + 1` as soon as the distance is known to exceed `max`.
 */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let beforeLast: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const isSame = a[i - 1] === b[j - 1];
      let distance = Math.min(
        (last[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
        (last[j - 1] ?? 0) + (isSame ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        distance = Math.min(distance, (beforeLast[j - 2] ?? 0) + 1);
      }
      row.push(distance);
      if (distance < best) best = distance;
    }
    if (best > max) return max + 1;
    beforeLast = last;
    last = row;
  }
  return Math.min(last[b.length] ?? 0, max + 1);
}

/** Edits allowed for a word. Short words are too close to each other to guess. */
export function maxEdits(length: number): number {
  if (length < 4) return 0;
  return length < 6 ? 1 : 2;
}

/** People rarely get the first letter wrong, other than by swapping it with the second. */
const sharesStart = (a: string, b: string): boolean =>
  a[0] === b[0] || (a[0] === b[1] && a[1] === b[0]);

/** From this length on, two edits of any kind still leave a word recognisable. */
const LONG_WORD = 8;

/** "Instruction" and "instructor" differ in their ending: two words, and not a typo. */
const ENDING_LENGTH = 3;

const isAnagram = (a: string, b: string): boolean => [...a].sort().join('') === [...b].sort().join('');

/** Whether two edits mostly moved letters: "contatc" for "contact", but not "context". */
function isReordered(a: string, b: string): boolean {
  let rest = b;
  let extra = 0;
  for (const letter of a) {
    if (rest.includes(letter)) rest = rest.replace(letter, '');
    else extra += 1;
  }
  return extra <= 1 && rest.length <= 1;
}

/** Many real words are only an edit or two apart, so a small distance alone is not enough. */
function isLikelyTypo(term: string, candidate: string, distance: number): boolean {
  if (distance <= 1) {
    // "Love" and "live", or "here" and "hire": a replaced letter says too little in a short word.
    return term.length > 4 || candidate.length !== term.length || isAnagram(term, candidate);
  }
  if (isReordered(term, candidate)) return true;
  const start = Math.min(term.length, candidate.length) - ENDING_LENGTH;
  return term.length >= LONG_WORD && term.slice(0, start) !== candidate.slice(0, start);
}

/**
 * Real words that are one edit away from words that packs are likely to use, such as "plant" from
 * "plan". They are not misspelt. Shorter ones are left alone by `isLikelyTypo`.
 */
const COMMON_WORDS = new Set(
  (
    'born case cost crime fact false form group hard heart leave lunch main match money names party place plan plant point ' +
    'price reach ready score share sport stage start state still stone store story table tests tour trial worse worst wrong'
  )
    .split(' ')
    .map(stem),
);

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

const FIELD_WEIGHT = { alias: 5, title: 4, tag: 3, summary: 1.5, body: 1 } as const;
/** A word with at least this weight is something the pack is about, and not a passing mention. */
const TOPIC_WEIGHT = FIELD_WEIGHT.tag;
/** BM25: how soon repeating a word stops counting, and how much long texts are held back. */
const K1 = 4;
const B = 0.3;
/** Per word of the best alias found in the question, on top of its rarity: specific phrases win. */
const ALIAS_WORD_BONUS = 3;
/** Share of the question's (weighted) words that must match when no alias does. */
export const MIN_COVERAGE = 0.5;
/** Entries scoring below this share of the best match are treated as noise. */
const RELATED_RATIO = 0.55;

interface IndexedEntry {
  entry: KnowledgeEntry;
  /** What people call it: "Hearth" for "Hearth — Encrypted Tor Onion Messaging Server". */
  name: string;
  namePhrase: string;
  /** BM25 weight per term, before the rarity of the term. */
  terms: Map<string, number>;
  /**
   * Aliases as space-padded stem phrases, for whole-word containment checks. Fillers, such as
   * "who is", only count in a question that says nothing else.
   */
  phrases: { text: string; bonus: number; isFiller: boolean }[];
}

export interface PackIndex {
  pack: KnowledgePack;
  entries: IndexedEntry[];
  byId: Map<string, IndexedEntry>;
  documentFrequency: Map<string, number>;
  /** Highest field weight per term. */
  topics: Map<string, number>;
  phrases: Set<string>;
  subjectTerms: Set<string>;
  /** Words that can be the target of a typo, by length. */
  vocabulary: Map<number, string[]>;
  /** Words of the places somebody worked at. Null if the pack has no experience entries. */
  employerTerms: Set<string> | null;
}

/** The inverse document frequency of BM25. Always above 0. */
const inverseFrequency = (total: number, found: number): number =>
  Math.log(1 + (total - found + 0.5) / (found + 0.5));

const indexCache = new WeakMap<KnowledgePack, PackIndex>();

/** "Programming Instructor at Whizara" -> "Whizara", "Hearth — Encrypted …" -> "Hearth". */
function nameOf({ title, category }: KnowledgeEntry): string {
  const name = title.split(/\s+[—–]\s+|:\s/)[0] ?? title;
  return (category === 'experience' && / at (.+)$/.exec(name)?.[1]) || name;
}

function collectEmployerTerms(entries: readonly IndexedEntry[]): Set<string> | null {
  const experience = entries.filter(({ entry }) => entry.category === 'experience');
  if (experience.length === 0) return null;
  return new Set(
    experience.flatMap(({ entry, name }) => {
      const inBold = (entry.details ?? []).flatMap((detail) => detail.match(/\*\*[^*]+\*\*/g) ?? []);
      return [name, ...(entry.aliases ?? []), ...inBold].flatMap(stems);
    }),
  );
}

export function indexPack(pack: KnowledgePack): PackIndex {
  const cached = indexCache.get(pack);
  if (cached) return cached;

  const subjectTerms = new Set(
    [pack.subject.name, ...(pack.subject.aliases ?? [])].flatMap((name) => stems(name)),
  );
  const documentFrequency = new Map<string, number>();
  const topics = new Map<string, number>();
  const raw = pack.entries.map((entry) => {
    /** Occurrences, each counted with the weight of its field. */
    const counts = new Map<string, number>();
    let length = 0;
    const add = (texts: readonly string[], weight: number): void => {
      // A word in five aliases is still one topic, but repetition in running text means more.
      const terms = texts.flatMap(stems);
      for (const term of weight >= TOPIC_WEIGHT ? new Set(terms) : terms) {
        counts.set(term, (counts.get(term) ?? 0) + weight);
        topics.set(term, Math.max(topics.get(term) ?? 0, weight));
      }
      length += terms.length;
    };
    add(entry.aliases ?? [], FIELD_WEIGHT.alias);
    add([entry.title], FIELD_WEIGHT.title);
    add(entry.tags ?? [], FIELD_WEIGHT.tag);
    add([entry.summary], FIELD_WEIGHT.summary);
    add([...(entry.details ?? []), ...(entry.context ?? [])], FIELD_WEIGHT.body);
    for (const term of counts.keys()) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
    return { entry, counts, length };
  });

  const averageLength = raw.reduce((sum, { length }) => sum + length, 0) / (raw.length || 1) || 1;
  const rarityOf = (term: string): number =>
    inverseFrequency(raw.length, STOP_WORDS.has(term) ? raw.length : (documentFrequency.get(term) ?? 0));
  const entries = raw.map(({ entry, counts, length }): IndexedEntry => {
    const saturation = K1 * (1 - B + (B * length) / averageLength);
    const name = nameOf(entry);
    return {
      entry,
      name,
      namePhrase: toPhrase(stems(name)),
      terms: new Map(
        [...counts].map(([term, count]) => [term, (count * (K1 + 1)) / (count + saturation)]),
      ),
      phrases: (entry.aliases ?? []).map((alias) => {
        const parts = stems(alias);
        const isFiller = parts.every((part) => STOP_WORDS.has(part) || subjectTerms.has(part));
        const bonus = parts.reduce((sum, part) => sum + ALIAS_WORD_BONUS + rarityOf(part), 0);
        return { text: toPhrase(parts), bonus, isFiller };
      }),
    };
  });

  const vocabulary = new Map<number, string[]>();
  for (const term of new Set([...subjectTerms, ...topics.keys()])) {
    // A word mentioned in passing is not worth guessing: "criminal" is not "critical".
    if ((topics.get(term) ?? TOPIC_WEIGHT) < TOPIC_WEIGHT && !subjectTerms.has(term)) continue;
    if (/\d/.test(term) || STOP_WORDS.has(term)) continue;
    const sameLength = vocabulary.get(term.length);
    if (sameLength) sameLength.push(term);
    else vocabulary.set(term.length, [term]);
  }

  const index: PackIndex = {
    pack,
    entries,
    byId: new Map(entries.map((indexed) => [indexed.entry.id, indexed])),
    documentFrequency,
    topics,
    phrases: new Set(entries.flatMap(({ phrases }) => phrases.map(({ text }) => text))),
    subjectTerms,
    vocabulary,
    employerTerms: collectEmployerTerms(entries),
  };
  indexCache.set(pack, index);
  return index;
}

/** The closest word of the pack. Among equally close ones, the one that is more of a topic. */
function correctTypo(index: PackIndex, term: string): string | null {
  // Numbers and codes are values: "CTS2961" is not a misspelt "CTS2960".
  if (/\d/.test(term) || COMMON_WORDS.has(term)) return null;
  let best: string | null = null;
  let bestDistance = maxEdits(term.length);
  if (bestDistance === 0) return null;
  let bestWeight = 0;
  for (let length = term.length - bestDistance; length <= term.length + maxEdits(term.length); length += 1) {
    // A shorter word has less room for mistakes too.
    if (length < 4) continue;
    for (const candidate of index.vocabulary.get(length) ?? []) {
      if (!sharesStart(term, candidate)) continue;
      const limit = Math.min(bestDistance, maxEdits(length));
      const distance = editDistance(term, candidate, limit);
      if (distance > limit) continue;
      if (distance > 0 && !isLikelyTypo(term, candidate, distance)) continue;
      const weight = index.topics.get(candidate) ?? FIELD_WEIGHT.alias;
      if (best === null || distance < bestDistance || weight > bestWeight) {
        best = candidate;
        bestDistance = distance;
        bestWeight = weight;
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Reading a question
// ---------------------------------------------------------------------------

interface QueryToken {
  /** As the visitor wrote it, lowercased. */
  surface: string;
  term: string;
  /**
   * `skip`: carries no meaning. `known`: in the pack. `unknown`: not in the pack, or in a sense
   * that the pack does not cover.
   */
  kind: 'skip' | 'known' | 'unknown';
}

export interface QueryAnalysis {
  /** Words that carry meaning, without duplicates. */
  terms: QueryToken[];
  /** The whole question in the wording of the pack, as a phrase. */
  phrase: string;
  /** It asks about an employer or prices that the pack does not have, so nothing similar will do. */
  isRuledOut: boolean;
}

/** Marks the end of a clause between words. */
const BREAK = '|';

/** How much the pack is about these words. An alias of their own beats a part of a longer one. */
function topicWeight(index: PackIndex, parts: readonly string[]): number {
  if (index.phrases.has(toPhrase(parts))) return FIELD_WEIGHT.alias + 1;
  return parts.length > 1 ? 0 : (index.topics.get(parts[0] ?? '') ?? 0);
}

/** The best way the pack has of saying the same, or null when it has no better one. */
function findSynonym(index: PackIndex, group: string[][], parts: string[]): string[] | null {
  let best: string[] | null = null;
  let bestWeight = Math.max(topicWeight(index, parts), TOPIC_WEIGHT - 1);
  for (const candidate of group) {
    const weight = topicWeight(index, candidate);
    if (weight > bestWeight) {
      best = candidate;
      bestWeight = weight;
    }
  }
  return best;
}

function readTokens(index: PackIndex, question: string): QueryToken[] {
  const marked = question.replaceAll(BREAK, ' ').replace(/[,;:!?…\n]|\.(?=\s|$)/g, ` ${BREAK} `);
  const surfaces = marked.split(BREAK).flatMap((clause) => [...words(clause), BREAK]);
  // "it" is a stop word, but upper-case "IT" is a field of work.
  const isIT = /\bIT\b/.test(question) && /[a-z]/.test(question);
  const stemmed = surfaces.map(stem);
  const tokens: QueryToken[] = [];

  for (let at = 0; at < surfaces.length; ) {
    const surface = surfaces[at] ?? '';
    const term = stemmed[at] ?? '';
    const match = SYNONYM_PHRASES.get(term)?.find(({ parts }) =>
      parts.every((part, offset) => stemmed[at + offset] === part),
    );
    // "Tech support" is a phrase of its own, in which "tech" does not stand for "technologies".
    const isInPhrase =
      index.phrases.has(toPhrase([term, stemmed[at + 1] ?? ''])) ||
      index.phrases.has(toPhrase([stemmed[at - 1] ?? '', term]));
    if (match && !index.subjectTerms.has(term) && !(match.parts.length === 1 && isInPhrase)) {
      const { parts, group } = match;
      const synonym = findSynonym(index, group, parts);
      if (synonym) {
        const phrase = surfaces.slice(at, at + parts.length).join(' ');
        for (const part of synonym) tokens.push({ surface: phrase, term: part, kind: 'known' });
        at += parts.length;
        continue;
      }
    }
    at += 1;

    if (surface === BREAK || index.subjectTerms.has(term)) {
      tokens.push({ surface, term, kind: 'skip' });
    } else if (STOP_WORDS.has(surface)) {
      tokens.push({ surface, term, kind: surface === 'it' && isIT ? 'known' : 'skip' });
    } else if (index.documentFrequency.has(term)) {
      tokens.push({ surface, term, kind: 'known' });
    } else {
      const corrected = correctTypo(index, term);
      if (corrected === null) tokens.push({ surface, term, kind: 'unknown' });
      else {
        const kind = index.subjectTerms.has(corrected) ? 'skip' : 'known';
        tokens.push({ surface, term: corrected, kind });
      }
    }
  }
  return tokens;
}

const WORK_WORDS = new Set(
  ('work works worked working job jobs employed employee intern interned interning internship hired ' +
    'role position career engineer developer manager consultant contractor contracted been').split(' '),
);
const TAKES_FOR = /^(?:work|intern|contracted)/;
const TAKES_BY = /^(?:employed|hired|contracted)/;
/** Words that may stand between "work" and "at", as in "work full time at". */
const MAX_WORK_GAP = 3;
/** What ends the name of an employer. */
const AFTER_EMPLOYER = new Set(
  'on in as since from during when while before after until to with where that who which doing is was he she'.split(' '),
);
/** Part of many company names, so not evidence for or against one. */
const COMPANY_WORDS = new Set('inc llc ltd corp corporation company co department dept office team'.split(' '));

/**
 * "Did he work at Google?" asks about an employer, so a project that uses the Google Maps API
 * is no answer. Names that no experience entry has are treated as unknown words. Returns
 * whether there were any.
 */
function checkEmployers(index: PackIndex, tokens: QueryToken[]): boolean {
  const { employerTerms } = index;
  if (!employerTerms) return false;
  let hasUnknown = false;
  for (let at = 0; at < tokens.length; at += 1) {
    const work = tokens[at]?.surface ?? '';
    if (!WORK_WORDS.has(work)) continue;
    let start = -1;
    for (let next = at + 1; next <= at + 1 + MAX_WORK_GAP; next += 1) {
      const word = tokens[next]?.surface;
      if (word === undefined || word === BREAK) break;
      if (word === 'at' || (word === 'for' && TAKES_FOR.test(work)) || (word === 'by' && TAKES_BY.test(work))) {
        start = next + 1;
        break;
      }
    }
    if (start < 0) continue;

    let name: QueryToken[] = [];
    let isUnknownEmployer = false;
    const finishName = (): void => {
      const known = name.every(({ surface, term }) => COMPANY_WORDS.has(surface) || employerTerms.has(term));
      if (!known) {
        isUnknownEmployer = true;
        for (const token of name) token.kind = 'unknown';
      } else {
        for (const token of name) if (!employerTerms.has(token.term)) token.kind = 'skip';
      }
      name = [];
    };
    for (let next = start; next < tokens.length; next += 1) {
      const token = tokens[next];
      if (!token || token.surface === BREAK || AFTER_EMPLOYER.has(token.surface)) break;
      if (token.surface === 'and' || token.surface === 'or') finishName();
      else if (token.kind !== 'skip') name.push(token);
    }
    finishName();
    const verb = tokens[at];
    // Otherwise "work" on its own would find the list of projects.
    if (isUnknownEmployer && verb) verb.kind = 'skip';
    hasUnknown ||= isUnknownEmployer;
  }
  return hasUnknown;
}

export function analyzeQuestion(index: PackIndex, question: string): QueryAnalysis {
  const tokens = readTokens(index, stripControlTokens(limitQuestion(question)));
  const hasUnknownEmployer = checkEmployers(index, tokens);
  // "Experience with React" is a question about React, and not about jobs.
  tokens.forEach((token, at) => {
    const isAbout = token.surface === 'experience' && /^(?:with|in|using)$/.test(tokens[at + 1]?.surface ?? '');
    if (isAbout && tokens[at + 2]?.kind === 'known') token.kind = 'skip';
  });
  const terms = new Map<string, QueryToken>();
  for (const token of tokens) {
    if (token.kind !== 'skip' && !terms.has(token.term)) terms.set(token.term, token);
  }
  const phrase = tokens
    .filter(({ surface }) => surface !== BREAK)
    // An unknown word must not complete an alias, such as "aws" in "work at AWS".
    .map(({ surface, term, kind }) =>
      kind === 'unknown' || (kind === 'skip' && surface === 'experience') ? '?' : term,
    );
  const isRuledOut =
    hasUnknownEmployer ||
    [...terms.values()].some(
      ({ term, kind }) => MONEY_TERMS.has(term) && (kind === 'unknown' || isPassingMoney(index, term)),
    );
  return { terms: [...terms.values()], phrase: toPhrase(phrase), isRuledOut };
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

const rarity = (index: PackIndex, term: string): number =>
  inverseFrequency(index.entries.length, index.documentFrequency.get(term) ?? 0);

const isPassingMoney = (index: PackIndex, term: string): boolean =>
  MONEY_TERMS.has(term) && (index.topics.get(term) ?? 0) < TOPIC_WEIGHT;

/** Share of the question that the pack knows words for, by rarity. 1 for a question without any. */
export function knownShare(index: PackIndex, { terms }: QueryAnalysis): number {
  let known = 0;
  let total = 0;
  for (const { term, kind } of terms) {
    const weight = rarity(index, term);
    total += weight;
    if (kind === 'known' && !isPassingMoney(index, term)) known += weight;
  }
  return total > 0 ? known / total : 1;
}

/**
 * Relevant entries, best first. `pinnedId` is the entry that a reference such as "it" stands
 * for: it comes first, whatever else the question mentions.
 */
export function rankEntries(
  index: PackIndex,
  { terms, phrase }: QueryAnalysis,
  pinnedId?: string,
): ScoredKnowledge[] {
  const weighted = terms.map(({ term, kind }) => ({
    term,
    kind,
    weight: rarity(index, term),
    isPassing: isPassingMoney(index, term),
  }));
  const totalWeight = weighted.reduce((sum, { weight }) => sum + weight, 0);

  const ranked: ScoredKnowledge[] = [];
  for (const { entry, terms: entryTerms, phrases } of index.entries) {
    let score = 0;
    let matchedWeight = 0;
    let hasEvidence = false;
    for (const { term, kind, weight, isPassing } of weighted) {
      const impact = kind === 'known' ? entryTerms.get(term) : undefined;
      if (impact === undefined) continue;
      score += impact * weight;
      matchedWeight += weight;
      hasEvidence ||= !isPassing;
    }

    let aliasBonus = 0;
    for (const { text, bonus, isFiller } of phrases) {
      if (isFiller && terms.length > 0) continue;
      if (bonus > aliasBonus && phrase.includes(text)) aliasBonus = bonus;
    }
    score += aliasBonus;

    const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
    if (aliasBonus > 0 || (hasEvidence && coverage >= MIN_COVERAGE)) ranked.push({ entry, score });
  }
  // Sort is stable, so ties keep pack order.
  ranked.sort((a, b) => b.score - a.score);
  const best = ranked[0]?.score ?? 0;
  return pinEntry(
    index,
    ranked.filter(({ score }) => score >= best * RELATED_RATIO),
    pinnedId,
  );
}

/** Moves an entry to the front, adding it if necessary. */
export function pinEntry(
  index: PackIndex,
  ranked: ScoredKnowledge[],
  pinnedId: string | undefined,
): ScoredKnowledge[] {
  const pinned = pinnedId === undefined ? undefined : index.byId.get(pinnedId)?.entry;
  if (!pinned || ranked[0]?.entry === pinned) return ranked;
  const score = ranked[0]?.score ?? 0;
  return [{ entry: pinned, score }, ...ranked.filter(({ entry }) => entry !== pinned)];
}

/** Words of the question, as the visitor spelt them, that the answer says nothing about. */
export function findUncovered(
  index: PackIndex,
  { terms }: QueryAnalysis,
  answer: KnowledgeEntry,
): string[] {
  const answerTerms = index.byId.get(answer.id)?.terms;
  return terms
    .filter(
      ({ term, kind }) =>
        kind === 'unknown' || (isPassingMoney(index, term) && !answerTerms?.has(term)),
    )
    .map(({ surface }) => surface);
}

// ---------------------------------------------------------------------------
// Names, for references between turns
// ---------------------------------------------------------------------------

/** Whether the question itself says which entry it is about. */
export function namesEntry(index: PackIndex, { phrase }: QueryAnalysis, focus: KnowledgeEntry): boolean {
  return index.entries.some(({ entry, namePhrase, phrases }) => {
    if (phrase.includes(namePhrase)) return true;
    if (entry.category !== focus.category && entry.category !== 'project') return false;
    // "This project" does not name the list of projects.
    if (listedEntries(index, entry).length > 0) return false;
    // "Tidepool" for "TidepoolHub", but not "Rust" for a skill that lists it.
    const joinedName = namePhrase.replaceAll(' ', '');
    return phrases.some(
      ({ text }) => phrase.includes(text) && joinedName.startsWith(text.replaceAll(' ', '')),
    );
  });
}

/** Whether "it" belongs to a phrase of the pack, as in "it support" typed in lower case. */
export function hasPhraseWithIt(index: PackIndex, question: string): boolean {
  const phrase = toPhrase(stems(question));
  for (const text of index.phrases) if (text.includes(' it ') && phrase.includes(text)) return true;
  return false;
}

const listCache = new WeakMap<KnowledgeEntry, (string | null)[]>();

/**
 * The entries that the bullets of an overview stand for, in order. A bullet without an entry of
 * its own is null, so that "the third one" still counts it. Empty when the entry is no list.
 */
export function listedEntries(index: PackIndex, entry: KnowledgeEntry): readonly (string | null)[] {
  const cached = listCache.get(entry);
  if (cached) return cached;
  const items = (entry.details ?? []).map((detail) => {
    // "**Hearth** (2026) — encrypted …": only what comes before the description is a name.
    const lead = /^(.+?)(?:\s[—–]\s|:)/.exec(detail)?.[1] ?? '';
    const phrase = toPhrase(stems(detail.slice(0, lead.length + 60)));
    const leadPhrase = toPhrase(stems(lead));
    let found: string | null = null;
    let foundLength = 0;
    for (const other of index.entries) {
      if (other.entry === entry || other.entry.category !== entry.category) continue;
      if (phrase.includes(other.namePhrase) && other.namePhrase.length > foundLength) {
        found = other.entry.id;
        foundLength = other.namePhrase.length;
      }
      for (const { text } of other.phrases) {
        if (leadPhrase.includes(text) && text.length > foundLength) {
          found = other.entry.id;
          foundLength = text.length;
        }
      }
    }
    return lead ? found : null;
  });
  const isList = items.filter((id) => id !== null).length >= 2;
  const result = isList ? items : [];
  listCache.set(entry, result);
  return result;
}
