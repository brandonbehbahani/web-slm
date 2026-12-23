import type { ConversationMemory, ResolvedQuestion } from './memory';
import {
  analyzeQuestion,
  findUncovered,
  indexPack,
  rankEntries,
  type PackIndex,
  type QueryAnalysis,
} from './retrieval';
import type { AskResponse, Citation, KnowledgeEntry, KnowledgePack, ScoredKnowledge } from './types';

export { limitQuestion, MAX_QUESTION_LENGTH } from './retrieval';

/**
 * Instant answers from a knowledge pack: retrieval plus templated output.
 * No model and no network, so it can only ever repeat what the pack says.
 */

const MAX_REPEATED_WORDS = 8;
const MAX_REPEATED_WORD_LENGTH = 40;

/** A question that has been searched, so that it can be answered more than once. */
export interface SearchResult {
  /** As the visitor asked it. */
  asked: string;
  resolved: ResolvedQuestion;
  index: PackIndex;
  analysis: QueryAnalysis;
  /** Best first. Empty when nothing matches well enough. */
  ranked: ScoredKnowledge[];
  /** Only similar in meaning, without a word in common. Too uncertain to let a model build on. */
  isGuess?: boolean;
}

export function searchKnowledge(
  pack: KnowledgePack,
  question: string,
  memory?: ConversationMemory,
): SearchResult {
  const index = indexPack(pack);
  const resolved = memory?.resolve(question) ?? { question };
  const analysis = analyzeQuestion(index, resolved.question);
  const ranked = rankEntries(index, analysis, resolved.entryId);
  return { asked: question, resolved, index, analysis, ranked };
}

export function recordSearch(memory: ConversationMemory, { asked, resolved, ranked }: SearchResult): void {
  memory.record({
    question: asked,
    resolvedQuestion: resolved.question,
    entryIds: ranked.map(({ entry }) => entry.id),
  });
}

/**
 * Relevant entries, highest score first. Empty when nothing matches well enough. With a memory,
 * references such as "it" are resolved first. The memory itself is not changed.
 */
export function retrieveKnowledge(
  pack: KnowledgePack,
  query: string,
  topK = 3,
  memory?: ConversationMemory,
): ScoredKnowledge[] {
  return searchKnowledge(pack, query, memory).ranked.slice(0, Math.max(0, topK));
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

/** Capped, so that a pasted text is not echoed. */
function quoteUncovered(found: readonly string[]): string {
  const quoted = found
    .slice(0, MAX_REPEATED_WORDS)
    .map((word) =>
      word.length > MAX_REPEATED_WORD_LENGTH ? `${word.slice(0, MAX_REPEATED_WORD_LENGTH)}…` : word,
    );
  return `${quoted.join(' ')}${found.length > MAX_REPEATED_WORDS ? ' …' : ''}`;
}

/** Words an answer from a search. */
export function answerSearch({ asked, resolved, index, analysis, ranked }: SearchResult): AskResponse {
  const startedAt = performance.now();
  const { pack } = index;
  const respond = (text: string, cited: KnowledgeEntry[]): AskResponse => ({
    question: asked,
    ...(resolved.question === asked ? {} : { resolvedQuestion: resolved.question }),
    text,
    source: 'instant-knowledge',
    device: 'fallback',
    tier: 'instant-knowledge',
    latencyMs: performance.now() - startedAt,
    citations: cited.map(toCitation),
  });

  const best = ranked[0];
  if (!best) {
    const find = (id: string | undefined): KnowledgeEntry | undefined =>
      pack.entries.find((entry) => entry.id === id);
    // A greeting or "who is Brandon?" leaves no terms: introduce the subject.
    const intro = analysis.terms.length === 0 ? find(pack.defaultEntryId) : undefined;
    if (intro) return respond(renderEntry(intro), [intro]);
    const contact = find(pack.contactEntryId);
    return respond(renderUnknown(pack, contact), contact ? [contact] : []);
  }

  const cited = [best.entry];
  const blocks: string[] = [];

  // "Kubernetes experience" matches the experience entry, but the pack never mentions
  // Kubernetes. Say so instead of letting a general answer imply otherwise.
  const uncovered = findUncovered(index, analysis, best.entry);
  if (uncovered.length > 0) {
    const quoted = quoteUncovered(uncovered);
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

/**
 * Answers from the pack alone. Synchronous, and never throws for a valid pack. With a memory,
 * references to earlier questions are resolved, and this question is added to it.
 */
export function answerFromKnowledge(
  pack: KnowledgePack,
  query: string,
  memory?: ConversationMemory,
): AskResponse {
  const startedAt = performance.now();
  const search = searchKnowledge(pack, query, memory);
  if (memory) recordSearch(memory, search);
  return { ...answerSearch(search), latencyMs: performance.now() - startedAt };
}
