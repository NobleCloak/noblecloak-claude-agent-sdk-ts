import { describe, expect, it } from 'vitest';

import { createOutcome } from './outcome.js';

describe('createOutcome', () => {
  it('exits 1 when the stream ended without a result message', () => {
    const outcome = createOutcome();
    expect(outcome.finished).toBe(false);
    expect(outcome.exitCode()).toBe(1);
  });

  it('exits 0 after a result that is not an error', () => {
    const outcome = createOutcome();
    outcome.result(false);
    expect(outcome.finished).toBe(true);
    expect(outcome.exitCode()).toBe(0);
  });

  it('exits 1 after a result that is an error', () => {
    const outcome = createOutcome();
    outcome.result(true);
    expect(outcome.finished).toBe(true);
    expect(outcome.exitCode()).toBe(1);
  });
});
