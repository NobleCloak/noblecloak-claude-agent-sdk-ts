import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PACKAGE_NAME } from './index.js';

describe('the package entry', () => {
  it('names the package its manifest names', () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')
    ) as {
      name: string;
    };
    expect(PACKAGE_NAME).toBe(manifest.name);
  });
});
