import { describe, expect, it } from 'vitest';

import { defaultToolRef, resolveToolRef } from './tool-refs.js';

describe('the default tool refs', () => {
  it.each([
    ['Bash', 'tool:claude-code:bash'],
    ['WebFetch', 'tool:claude-code:webfetch'],
    ['Agent', 'tool:claude-code:agent'],
    ['mcp__tracker__search', 'mcp__tracker__search'],
    ['mcp__Server__Tool', 'mcp__Server__Tool'],
  ])('map %s to %s', (name, ref) => {
    expect(defaultToolRef(name)).toBe(ref);
  });

  it('map an empty name to nothing', () => {
    expect(defaultToolRef('')).toBeUndefined();
  });
});

describe('resolving a tool ref', () => {
  it('uses the default scheme when no toolRefs are given', () => {
    expect(resolveToolRef(undefined, 'Read')).toBe('tool:claude-code:read');
  });

  it('prefers a map entry, and falls back to the default for a name the map lacks', () => {
    const refs = { Read: 'mcp:tracker:search' };
    expect(resolveToolRef(refs, 'Read')).toBe('mcp:tracker:search');
    expect(resolveToolRef(refs, 'Bash')).toBe('tool:claude-code:bash');
  });

  it('does not read a map name from the prototype', () => {
    expect(resolveToolRef({}, 'constructor')).toBe('tool:claude-code:constructor');
    expect(resolveToolRef({}, 'toString')).toBe('tool:claude-code:tostring');
  });

  it('lets a function decide for every name, and treats undefined, empty and non-string as unmapped', () => {
    const only = (name: string): string | undefined => (name === 'Read' ? 'x:read' : undefined);
    expect(resolveToolRef(only, 'Read')).toBe('x:read');
    expect(resolveToolRef(only, 'Bash')).toBeUndefined();
    expect(resolveToolRef(() => '', 'Read')).toBeUndefined();
    expect(resolveToolRef({ Read: '' }, 'Read')).toBeUndefined();
    expect(resolveToolRef(undefined, 7 as never)).toBeUndefined();
  });
});
