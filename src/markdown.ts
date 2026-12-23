/**
 * Renders the small Markdown subset used in answers: paragraphs, "- " bullets,
 * **bold** and [links](url). It builds DOM nodes and never parses HTML, so model
 * output cannot inject markup.
 */

const INLINE = /\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
const SAFE_URL = /^(https?:\/\/|mailto:|tel:)/i;

export type LinkFilter = (href: string) => boolean;

function appendInline(parent: Node, text: string, allowLink: LinkFilter): void {
  let position = 0;
  for (const match of text.matchAll(INLINE)) {
    const [raw, bold, label, href] = match;
    parent.appendChild(document.createTextNode(text.slice(position, match.index)));
    position = match.index + raw.length;

    if (bold !== undefined) {
      const strong = document.createElement('strong');
      strong.textContent = bold;
      parent.appendChild(strong);
    } else if (label !== undefined && href !== undefined) {
      parent.appendChild(
        SAFE_URL.test(href) && allowLink(href)
          ? createLink(label, href)
          : document.createTextNode(label),
      );
    }
  }
  parent.appendChild(document.createTextNode(text.slice(position)));
}

export function createLink(label: string, href: string): HTMLAnchorElement {
  const link = document.createElement('a');
  link.textContent = label;
  link.href = href;
  if (/^https?:/i.test(href)) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  return link;
}

export function renderMarkdown(text: string, allowLink: LinkFilter = () => true): DocumentFragment {
  const fragment = document.createDocumentFragment();
  let list: HTMLUListElement | null = null;
  let paragraph: HTMLParagraphElement | null = null;

  for (const line of text.split('\n')) {
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line)?.[1];
    if (bullet !== undefined) {
      paragraph = null;
      list ??= fragment.appendChild(document.createElement('ul'));
      appendInline(list.appendChild(document.createElement('li')), bullet, allowLink);
    } else if (!line.trim()) {
      list = null;
      paragraph = null;
    } else {
      list = null;
      if (paragraph) paragraph.appendChild(document.createElement('br'));
      paragraph ??= fragment.appendChild(document.createElement('p'));
      appendInline(paragraph, line, allowLink);
    }
  }
  return fragment;
}
