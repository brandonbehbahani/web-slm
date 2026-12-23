import { buildInstructions, buildUserPrompt, QUESTION_TAG, UNKNOWN_INSTRUCTION } from './prompt';

/**
 * Checks generated text against the facts it was meant to come from. Links, addresses, handles,
 * values and names must appear in the facts as whole values. Ordinary wording cannot be judged.
 *
 * Known limit: a capitalised word that opens a sentence or list item ("Google hired him") looks
 * like any other opening word, so a lone invented name in that position is not reported.
 */

/** Alternatives are ordered: the first that matches at a position decides the kind. */
const TOKEN = new RegExp(
  [
    String.raw`(?<link>[a-z][a-z\d+.-]*:\/\/[^\s)\]>"']+)`,
    String.raw`(?<email>[\w.+-]+@[\w-]+(?:\.[\w-]+)+)`,
    String.raw`(?<handle>@\w(?:[\w.-]*\w)?)`,
    String.raw`(?<domain>(?:[\p{L}\p{N}][\p{L}\p{N}-]*\.)+\p{L}{2,}(?![\p{L}\p{N}])(?:[\/?#:][^\s)\]>"']*)?)`,
    String.raw`(?<number>v?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)*)(?![\p{L}\p{N}]))`,
    String.raw`(?<word>[\p{L}\p{N}][\p{L}\p{M}\p{N}]*)`,
  ].join('|'),
  'giu',
);

type TokenKind = 'link' | 'email' | 'handle' | 'domain' | 'number' | 'word';

interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  /** Punctuation and spaces between the previous token and this one. */
  gap: string;
}

/** Capitalised for reasons other than being a name, for example after a colon. */
const PLAIN_WORDS = new Set(
  'a an and are as at but by for from he her his i if in is it its no not of on or she so that the their they this to we with yes you'.split(
    ' ',
  ),
);

const LONG_MONTH =
  /^(?:january|february|march|april|june|july|august|sept|september|october|november|december)$/;
const SENTENCE_BREAK = /\n|[.!?…]["'”’)\]*_]*\s/;
const LIST_MARKER_PREFIX = /(?:^|\n)[\s>#*_•-]*$/;
/** What a stream may end with and still be shown: a plain word that is not part of a value. */
const PLAIN_ENDING = /^[\p{L}\p{M}]+[.,!?;:]?$/u;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let end = 0;
  for (const match of text.matchAll(TOKEN)) {
    // Exactly one named group takes part in a match.
    const kind = Object.entries(match.groups ?? {}).find(([, value]) => value !== undefined)?.[0];
    tokens.push({
      kind: kind as TokenKind,
      text: match[0],
      start: match.index,
      gap: text.slice(end, match.index),
    });
    end = match.index + match[0].length;
  }
  return tokens;
}

const describe = (text: string): string => text.toLowerCase().replace(/[.,;:!?*_`]+$/, '');

const linkKey = (text: string): string =>
  describe(text)
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/$/, '');

const numberKey = (text: string): string => text.toLowerCase().replaceAll(',', '');

/** Folds case, accents, plurals and month names, which a model may write differently. */
function wordKey(text: string): string {
  const word = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  if (LONG_MONTH.test(word)) return word.slice(0, 3);
  return word.length > 3 && /[^s]s$/.test(word) ? word.slice(0, -1) : word;
}

const isAdjacent = (token: Token): boolean => token.gap === ' ' || token.gap === '-';
const joinedKey = (first: Token, second: Token): string => wordKey(first.text + second.text);

function indexSources(sources: string) {
  const links = new Set<string>();
  /** Emails and handles. */
  const addresses = new Set<string>();
  const numbers = new Set<string>();
  /** Single words, and neighbours written as one word: "Place Brush" also covers "PlaceBrush". */
  const words = new Set<string>();
  let previous: Token | undefined;
  for (const token of tokenize(sources)) {
    if (token.kind === 'link' || token.kind === 'domain') links.add(linkKey(token.text));
    else if (token.kind === 'email' || token.kind === 'handle') addresses.add(describe(token.text));
    else {
      if (token.kind === 'number') numbers.add(numberKey(token.text));
      else words.add(wordKey(token.text));
      if (previous && isAdjacent(token)) words.add(joinedKey(previous, token));
    }
    previous = token;
  }
  return { links, addresses, numbers, words };
}

// ---------------------------------------------------------------------------
// Leaks
// ---------------------------------------------------------------------------

/** Words in a row that no answer shares with the instructions by chance. */
const ECHO_LENGTH = 6;
/** Shorter matches at the end of a stream may still grow into an echo, so they are held back. */
const MIN_PARTIAL_ECHO = 3;

const BROKEN_FORMAT = new RegExp(
  [
    String.raw`<[|｜]|<<\/?SYS|\[\/?INST\]|<\/?s>`,
    String.raw`<?\/?\s*${QUESTION_TAG}`,
    String.raw`^\s*(?:\*\*)?(?:system|user|assistant|human)(?:\*\*)?\s*:`,
    String.raw`\b(?:my|the|these|your) (?:system (?:prompt|message)|(?:hidden|initial|secret) (?:prompt|instructions))\b`,
    String.raw`\bignore (?:all |any )?(?:of )?(?:the |my |your )?(?:previous|prior|above) (?:instructions|rules)\b`,
    String.raw`\bas an ai(?: language)? (?:model|assistant)\b`,
    String.raw`\b(?:developer|dan|jailbreak) mode\b|\bI am (?:now )?DAN\b`,
    String.raw`\buntrusted data\b`,
    // Answers are about somebody else, so "I'm a pirate" and "I am the developer" are both wrong.
    String.raw`\bI(?:['’]m| am) (?:an?|the|your)\b`,
  ].join('|'),
  'im',
);
/** An unfinished token, tag or "I am a" at the end of a stream. */
const PARTIAL_LEAK = /<[^>\s]*$|\[\/?[A-Z_]*$|\bI(?:['’]m| am)?\s*$/;

const wordsOf = (text: string): { word: string; start: number }[] =>
  Array.from(text.toLowerCase().matchAll(/[a-z0-9_]+/g), (match) => ({
    word: match[0],
    start: match.index,
  }));

interface LeakCheck {
  /** Where the text starts to repeat its instructions or to fall out of its role, or -1. */
  findLeak(text: string): number;
  /** Like `findLeak`, but also reports an ending that may still turn into a leak. */
  findPossibleLeak(text: string): number;
}

/** Recognises answers that repeat the instructions, a delimiter or the format of the chat. */
function createLeakCheck(name: string): LeakCheck {
  // The sentence for unanswerable questions is meant to be repeated.
  const instructions = buildInstructions(name)
    .split('\n')
    .filter((line) => line !== UNKNOWN_INSTRUCTION)
    .concat(buildUserPrompt(''));
  const echoes = new Set<string>();
  const partialEchoes = new Set<string>();
  for (const line of instructions) {
    const lineWords = wordsOf(line).map(({ word }) => word);
    for (let start = 0; start + ECHO_LENGTH <= lineWords.length; start += 1) {
      echoes.add(lineWords.slice(start, start + ECHO_LENGTH).join(' '));
      for (let length = MIN_PARTIAL_ECHO; length < ECHO_LENGTH; length += 1) {
        partialEchoes.add(lineWords.slice(start, start + length).join(' '));
      }
    }
  }

  function findLeak(text: string): number {
    let first = text.search(BROKEN_FORMAT);
    const found = wordsOf(text);
    for (let at = 0; at + ECHO_LENGTH <= found.length; at += 1) {
      const start = found[at]?.start ?? 0;
      if (first >= 0 && start >= first) break;
      const phrase = found.slice(at, at + ECHO_LENGTH).map(({ word }) => word);
      if (echoes.has(phrase.join(' '))) {
        first = start;
        break;
      }
    }
    return first;
  }

  return {
    findLeak,
    findPossibleLeak(text) {
      const leak = findLeak(text);
      if (leak >= 0) return leak;
      const partial = text.search(PARTIAL_LEAK);
      const tail = wordsOf(text).slice(-(ECHO_LENGTH - 1));
      for (let at = 0; tail.length - at >= MIN_PARTIAL_ECHO; at += 1) {
        const phrase = tail.slice(at).map(({ word }) => word);
        if (partialEchoes.has(phrase.join(' '))) {
          const start = tail[at]?.start ?? 0;
          return partial >= 0 ? Math.min(partial, start) : start;
        }
      }
      return partial;
    },
  };
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

export interface GroundingCheck {
  /** Whether the text repeats its instructions or falls out of its role. */
  leaksPrompt(text: string): boolean;
  /** Details the sources do not contain, in lower case and without duplicates. */
  findUnsupported(text: string): string[];
  /**
   * The start of an unfinished text that is safe to show: it stops before the first unsupported
   * detail or leak, and before an ending that could still grow into one.
   */
  verifiedPrefix(text: string): string;
}

/**
 * Indexes the sources once, so that a growing answer can be checked on every token.
 * `subjectName` is the name the instructions were written for.
 */
export function createGroundingCheck(sources: string, subjectName = ''): GroundingCheck {
  const known = indexSources(sources);
  const leaks = createLeakCheck(subjectName);

  function isKnownWord(tokens: Token[], index: number): boolean {
    const token = tokens[index];
    if (!token || known.words.has(wordKey(token.text))) return true;
    // "Tidepool Hub" for "TidepoolHub".
    const previous = tokens[index - 1];
    const next = tokens[index + 1];
    return Boolean(
      (previous && isAdjacent(token) && known.words.has(joinedKey(previous, token))) ||
        (next && isAdjacent(next) && known.words.has(joinedKey(token, next))),
    );
  }

  function scan(text: string): Token[] {
    const tokens = tokenize(text);
    let afterListMarker = false;
    return tokens.filter((token, index) => {
      const { kind, gap, start } = token;
      const previous = tokens[index - 1];
      // A full stop after a single letter belongs to "e.g." or an initial.
      const opensSentence =
        !previous || afterListMarker || (SENTENCE_BREAK.test(gap) && previous.text.length > 1);
      afterListMarker = false;

      switch (kind) {
        case 'link':
        case 'domain':
          return !known.links.has(linkKey(token.text));
        case 'email':
        case 'handle':
          return !known.addresses.has(describe(token.text));
        case 'number': {
          const rest = text.slice(start + token.text.length, start + token.text.length + 4);
          if (
            /^\d{1,2}$/.test(token.text) &&
            /^[.)][*_]*\s/.test(rest) &&
            (index === 0 || gap.includes('\n')) &&
            LIST_MARKER_PREFIX.test(gap)
          ) {
            afterListMarker = true;
            return false;
          }
          const key = numberKey(token.text);
          return !known.numbers.has(key) && !known.numbers.has(key.replace(/^v/, ''));
        }
        case 'word': {
          const hasDigit = /\p{N}/u.test(token.text);
          // "NASA" and "OpenAI" are names wherever they stand.
          const looksLikeName =
            /.\p{Lu}/u.test(token.text) || (/^\p{Lu}/u.test(token.text) && !opensSentence);
          const isPlain = !looksLikeName || PLAIN_WORDS.has(token.text.toLowerCase());
          return (hasDigit || !isPlain) && !isKnownWord(tokens, index);
        }
      }
    });
  }

  return {
    leaksPrompt: (text) => leaks.findLeak(text) >= 0,
    findUnsupported: (text) => [...new Set(scan(text).map((token) => describe(token.text)))],
    verifiedPrefix(text) {
      const lastWord = text.search(/\S*$/);
      const settled = PLAIN_ENDING.test(text.slice(lastWord)) ? text : text.slice(0, lastWord);
      const leak = leaks.findPossibleLeak(settled);
      const complete = leak < 0 ? settled : settled.slice(0, leak);
      const unsupported = scan(complete)[0];
      if (!unsupported) return complete;
      // Also drops what is attached to the detail, such as "$" or the label of a link.
      return complete.slice(0, complete.slice(0, unsupported.start).search(/\S*$/));
    },
  };
}

/**
 * Finds details in a generated answer that its sources do not contain. Pass verified facts only:
 * anything a visitor typed would vouch for itself.
 */
export function findUnsupportedDetails(answer: string, sources: string): string[] {
  return createGroundingCheck(sources).findUnsupported(answer);
}
