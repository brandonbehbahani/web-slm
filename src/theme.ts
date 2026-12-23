import type { WebSLMTheme, WebSLMThemeName } from './types';

export interface ResolvedTheme {
  scheme: 'dark' | 'light';
  /** Custom properties for the host element, as name and value. */
  properties: [name: string, value: string][];
}

export function resolveTheme(
  theme: WebSLMThemeName | WebSLMTheme = 'dark',
  prefersLight = false,
): ResolvedTheme {
  const { base = 'dark', ...tokens } = typeof theme === 'string' ? { base: theme } : theme;
  return {
    scheme: base === 'light' || (base === 'auto' && prefersLight) ? 'light' : 'dark',
    properties: Object.entries(tokens)
      .filter(([, value]) => value)
      .map(([token, value]) => [
        `--web-slm-${token.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
        value,
      ]),
  };
}
