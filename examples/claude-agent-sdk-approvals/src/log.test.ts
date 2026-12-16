import { afterEach, describe, expect, it, vi } from 'vitest';

import { env, say } from './log.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('say', () => {
  it('writes one JSON object per line, the event first', () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    say('agent_finished', { subtype: 'success' });
    expect(write).toHaveBeenCalledWith('{"event":"agent_finished","subtype":"success"}\n');
  });
});

describe('env', () => {
  it('reads a variable, and names the one that is missing or empty', () => {
    vi.stubEnv('NC_EXAMPLE_SET', 'value');
    vi.stubEnv('NC_EXAMPLE_EMPTY', '');
    expect(env('NC_EXAMPLE_SET')).toBe('value');
    expect(() => env('NC_EXAMPLE_EMPTY')).toThrow('NC_EXAMPLE_EMPTY is not set');
    expect(() => env('NC_EXAMPLE_NEVER_SET')).toThrow('NC_EXAMPLE_NEVER_SET is not set');
  });
});
