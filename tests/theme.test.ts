import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveTheme } from '../src/theme';
import type { WebSLMTheme } from '../src/types';

const ALL_TOKENS: Required<Omit<WebSLMTheme, 'base'>> = {
  bg: '#111',
  surface: '#222',
  text: '#eee',
  muted: '#999',
  accent: 'hotpink',
  accentText: '#000',
  border: '#333',
  radius: '4px',
  fontFamily: 'Georgia, serif',
};

describe('resolveTheme', () => {
  it('is dark by default, whatever the visitor prefers', () => {
    expect(resolveTheme(undefined, true)).toEqual({ scheme: 'dark', properties: [] });
    expect(resolveTheme({ accent: 'red' }, true).scheme).toBe('dark');
  });

  it('follows the visitor only with auto', () => {
    expect(resolveTheme('auto', true).scheme).toBe('light');
    expect(resolveTheme('auto', false).scheme).toBe('dark');
    expect(resolveTheme({ base: 'auto' }, true).scheme).toBe('light');
    expect(resolveTheme('light', false).scheme).toBe('light');
    expect(resolveTheme('dark', true).scheme).toBe('dark');
  });

  it('turns tokens into custom properties, without the base or empty values', () => {
    expect(resolveTheme({ base: 'light', accentText: '#fff', radius: '0px', bg: '' })).toEqual({
      scheme: 'light',
      properties: [
        ['--web-slm-accent-text', '#fff'],
        ['--web-slm-radius', '0px'],
      ],
    });
  });

  it('only produces properties that the stylesheet reads', () => {
    const css = readFileSync(new URL('../src/widget.css', import.meta.url), 'utf8');
    const { properties } = resolveTheme(ALL_TOKENS);
    expect(properties).toHaveLength(Object.keys(ALL_TOKENS).length);
    for (const [name] of properties) expect(css).toContain(`var(${name},`);
  });
});
