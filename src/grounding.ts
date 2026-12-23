/** URLs, email addresses, @handles, and numbers of two or more digits. */
const CHECKABLE = /https?:\/\/[^\s)\]>"']+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|@\w+|\d[\d,.]*\d/g;

const simplify = (text: string): string => text.toLowerCase().replace(/[.,;:!?]+$/, '');

/**
 * Finds details in a generated answer that its sources do not contain. This catches
 * invented links, addresses, dates and figures. It cannot judge ordinary wording.
 */
export function findUnsupportedDetails(answer: string, sources: string): string[] {
  const supported = sources.toLowerCase();
  const details = (answer.match(CHECKABLE) ?? []).map(simplify);
  return [...new Set(details)].filter((detail) => !supported.includes(detail));
}
