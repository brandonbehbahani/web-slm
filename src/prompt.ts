/** The question as every model sees it, so that all tiers are asked the same thing. */
export function buildUserPrompt(question: string): string {
  return `Using only the information above, answer this question: ${question}`;
}
