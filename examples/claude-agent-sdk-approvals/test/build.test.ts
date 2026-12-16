import { describe, expect, it } from 'vitest';

import { rebuildsAdapter } from './build.js';

describe('test setup', () => {
  it('rebuilds the adapter only when turbo has not built it', () => {
    expect(rebuildsAdapter({})).toBe(true);
    // Under turbo the adapter's build already ran; rebuilding it would empty its dist while lint runs.
    expect(rebuildsAdapter({ TURBO_HASH: 'abc123' })).toBe(false);
  });
});
