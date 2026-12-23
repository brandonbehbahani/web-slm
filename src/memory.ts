import {
  analyzeQuestion,
  hasPhraseWithIt,
  indexPack,
  listedEntries,
  namesEntry,
  type PackIndex,
} from './retrieval';
import type { ConversationTurn, KnowledgeEntry, KnowledgePack } from './types';

/**
 * Remembers what a conversation was about, and replaces references such as "it" or "the second
 * one" with names before anything is searched. Instant answers and all models benefit alike.
 */

/** References rarely reach further back, and it bounds what is kept. */
const MAX_TURNS = 8;

export interface ResolvedQuestion {
  /** The question with its references replaced by names. */
  question: string;
  /** The entry the references stand for. */
  entryId?: string;
  /** What the question asks besides its references. Only set along with `entryId`. */
  rest?: string;
  /** The question a follow-up builds on. Not set for questions that stand on their own. */
  earlier?: string;
}

export interface ConversationMemory {
  /** Oldest first. */
  readonly turns: readonly ConversationTurn[];
  resolve(question: string): ResolvedQuestion;
  record(turn: ConversationTurn): void;
  clear(): void;
}

// ---------------------------------------------------------------------------
// Vocabulary of references
// ---------------------------------------------------------------------------

const setOf = (list: string): ReadonlySet<string> => new Set(list.split(' '));

const positions = (list: string): [string, number][] =>
  list.split(' ').map((word, index) => [word, index % 10]);
const ORDINALS = new Map(
  positions(
    'first second third fourth fifth sixth seventh eighth ninth tenth 1st 2nd 3rd 4th 5th 6th 7th 8th 9th 10th',
  ),
);
const NUMBERS = new Map(positions('one two three four five six seven eight nine ten 1 2 3 4 5 6 7 8 9 10'));

/** Nouns that can stand for an entry, and the category they fit. Null fits everything. */
const NOUNS = new Map<string, string | null>(
  [
    ['one thing item entry topic option', null] as const,
    ['project app application website repo repository tool program product', 'project'] as const,
    ['job role position company employer', 'experience'] as const,
  ].flatMap(([nouns, category]) => nouns.split(' ').map((noun) => [noun, category] as const)),
);

/** Words after which "this" and "that" stand on their own, unlike in "the app that he built". */
const BEFORE_PRONOUN = setOf(
  'is was does did do can could will would has about of in on for with from to and or but so than like at by how what ' +
    'why when where who use used using build built made make explain describe know understand run',
);
/** Words that cannot be what "this" and "that" point at, so they are pronouns before them. */
const AFTER_PRONOUN = setOf(
  'is was does did do can could will would has have had about in on for with from to and or but work works run runs use ' +
    'uses used built build made written support supports mean means again exactly please s',
);
/** "Is it possible …" is about nothing in particular. */
const IMPERSONAL = setOf(
  'possible ok okay fine alright true likely worth easy hard difficult time',
);
const COPULA = setOf('is was s would be');
/** Categories of entries that nobody calls "it". */
const ABOUT_A_PERSON = setOf('profile contact availability');
const PLURAL = setOf('they them these those their');

// ---------------------------------------------------------------------------
// Resolving
// ---------------------------------------------------------------------------

interface Word {
  text: string;
  start: number;
  end: number;
}

interface Replacement {
  start: number;
  end: number;
  entryId: string;
  /** Written after the name: "its tests" becomes "Hearth's tests". */
  suffix?: string;
}

function readWords(question: string): Word[] {
  return Array.from(question.matchAll(/[\p{L}\p{N}]+/gu), (match) => ({
    text: match[0].toLowerCase(),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

const fits = (category: string | null | undefined, entry: KnowledgeEntry | undefined): boolean =>
  category === null || category === undefined || category === entry?.category;

/** "the second one", "third project", "the last", "number two", "#2" */
function findListReferences(
  index: PackIndex,
  question: string,
  found: readonly Word[],
  list: readonly (string | null)[],
): Replacement[] {
  const replacements: Replacement[] = [];
  const entryAt = (position: number): KnowledgeEntry | undefined => {
    const id = list[position];
    return id ? index.byId.get(id)?.entry : undefined;
  };

  for (const [at, word] of found.entries()) {
    const previous = found[at - 1];
    const next = found[at + 1];
    let from = word;
    let to = word;
    let position: number | undefined;

    if (word.text === 'number' && next && NUMBERS.has(next.text)) {
      position = NUMBERS.get(next.text);
      to = next;
    } else if (question[word.start - 1] === '#') {
      position = NUMBERS.get(word.text);
      from = { ...word, start: word.start - 1 };
    } else {
      const isLast = word.text === 'last';
      position = isLast ? list.length - 1 : ORDINALS.get(word.text);
      if (position === undefined) continue;
      const hasThe = previous?.text === 'the';
      if (hasThe) from = previous;
      const noun = next && question.slice(word.end, next.start).trim() === '' ? next : undefined;
      if (noun && NOUNS.has(noun.text)) {
        const category = NOUNS.get(noun.text);
        // "His last job" is the most recent one, which is not the last line of a résumé.
        if (!fits(category, entryAt(position)) || (isLast && category === 'experience')) continue;
        to = noun;
      } else if (!hasThe || (noun && !AFTER_PRONOUN.has(noun.text))) {
        // "The first programming language" is not about the list.
        continue;
      }
    }
    const entry = position === undefined ? undefined : entryAt(position);
    if (entry) replacements.push({ start: from.start, end: to.end, entryId: entry.id });
  }
  return replacements;
}

/** "it", "its", "that", "this one", "the project" */
function findPronouns(question: string, found: readonly Word[], focus: KnowledgeEntry): Replacement[] {
  const replacements: Replacement[] = [];
  for (const [at, word] of found.entries()) {
    const previous = found[at - 1]?.text;
    const next = found[at + 1];
    const entryId = focus.id;
    switch (word.text) {
      case 'it': {
        // The field of work, unless the whole question is in capitals.
        if (question.slice(word.start, word.end) === 'IT' && /[a-z]/.test(question)) break;
        const afterNext = found[at + 2]?.text ?? '';
        const isImpersonal = IMPERSONAL.has(next?.text ?? '')
          ? COPULA.has(previous ?? '')
          : COPULA.has(next?.text ?? '') && IMPERSONAL.has(afterNext);
        if (isImpersonal) break;
        replacements.push({ start: word.start, end: word.end, entryId });
        break;
      }
      case 'its':
        replacements.push({ start: word.start, end: word.end, entryId, suffix: "'s" });
        break;
      case 'the':
      case 'this':
      case 'that': {
        const category = next ? NOUNS.get(next.text) : undefined;
        if (next && category !== undefined) {
          // "The one that …" introduces something new.
          const isOpen = word.text === 'the' && category === null;
          if (!isOpen && fits(category, focus)) {
            replacements.push({ start: word.start, end: next.end, entryId });
          }
        } else if (
          word.text !== 'the' &&
          (previous === undefined || BEFORE_PRONOUN.has(previous)) &&
          (next === undefined || AFTER_PRONOUN.has(next.text) || /[?!.,]/.test(question.slice(word.end, next.start)))
        ) {
          replacements.push({ start: word.start, end: word.end, entryId });
        }
        break;
      }
    }
  }
  return replacements;
}

/** "Tell me more", "more details please", "go on" */
const MORE =
  /^\W*(?:(?:and|ok|okay|yes|please|can you|could you)\W+)*(?:(?:tell|give|show) me |say )?(?:(?:some|a bit|a little) )?more(?: (?:details?|info|information))?(?: please)?\W*$|^\W*(?:go on|continue|elaborate)\W*$/i;

function applyReplacements(
  index: PackIndex,
  question: string,
  replacements: readonly Replacement[],
  entryId: string,
): ResolvedQuestion {
  let resolved = '';
  let rest = '';
  let end = 0;
  for (const { start, end: stop, entryId: id, suffix = '' } of replacements) {
    const between = question.slice(end, start);
    resolved += `${between}${index.byId.get(id)?.name ?? ''}${suffix}`;
    rest += `${between} `;
    end = stop;
  }
  return { question: resolved + question.slice(end), entryId, rest: rest + question.slice(end) };
}

function resolveReferences(
  index: PackIndex,
  question: string,
  turns: readonly ConversationTurn[],
): ResolvedQuestion {
  const entryOf = (id: string | undefined): KnowledgeEntry | undefined =>
    id === undefined ? undefined : index.byId.get(id)?.entry;

  // Questions without an answer do not change the topic.
  const topics = turns.flatMap(({ entryIds }) => entryOf(entryIds[0]) ?? []);
  const latest = topics.at(-1);
  if (!latest) return { question };
  let list: readonly (string | null)[] = [];
  for (const entry of topics) {
    const items = listedEntries(index, entry);
    if (items.length > 0) list = items;
  }

  const found = readWords(question);
  const fromList = findListReferences(index, question, found, list);
  const [first] = fromList;
  if (first) return applyReplacements(index, question, fromList, first.entryId);

  if (MORE.test(question)) {
    const { name = '' } = index.byId.get(latest.id) ?? {};
    return { question: `Tell me more about ${name}`, entryId: latest.id, rest: '' };
  }
  // "Tell me about Hearth", "Is he available?", "What is it built with?" is still about Hearth.
  const focus = topics.findLast(({ category }) => !ABOUT_A_PERSON.has(category));
  if (!focus) return { question };

  const isList = listedEntries(index, focus).length > 0;
  const analysis = analyzeQuestion(index, question);
  if (isList) {
    // "They" may also be a person, so it only means the list if the question has no other topic.
    const hasTopic = [...index.phrases].some((phrase) => analysis.phrase.includes(phrase));
    return !hasTopic && found.some(({ text }) => PLURAL.has(text))
      ? { question, entryId: focus.id, rest: question }
      : { question };
  }
  const pronouns = findPronouns(question, found, focus);
  if (pronouns.length === 0) return { question };
  // "Tell me about Hearth. Is it secure?" explains itself.
  if (namesEntry(index, analysis, focus) || hasPhraseWithIt(index, question)) return { question };
  return applyReplacements(index, question, pronouns, focus.id);
}

export function createConversationMemory(pack: KnowledgePack): ConversationMemory {
  let turns: ConversationTurn[] = [];
  return {
    get turns() {
      return turns;
    },
    resolve(question) {
      if (turns.length === 0) return { question };
      const resolved = resolveReferences(indexPack(pack), question, turns);
      if (resolved.entryId === undefined) return resolved;
      const earlier = turns.findLast(({ entryIds }) => entryIds.length > 0)?.resolvedQuestion;
      return earlier === undefined ? resolved : { ...resolved, earlier };
    },
    record(turn) {
      turns = [...turns, turn].slice(-MAX_TURNS);
    },
    clear() {
      turns = [];
    },
  };
}
