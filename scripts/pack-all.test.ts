import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { missingEntries, packAll, REQUIRED_ENTRIES, verifyTarballs } from './pack-all.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pack-fixture-'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', private: true, workspaces: ['packages/*'] })
  );
  mkdirSync(join(root, 'packages/a'), { recursive: true });
  writeFileSync(
    join(root, 'packages/a/package.json'),
    JSON.stringify({ name: '@noblecloak/a', version: '1.0.0' })
  );
  mkdirSync(join(root, 'packages/b'), { recursive: true });
  writeFileSync(
    join(root, 'packages/b/package.json'),
    JSON.stringify({ name: '@noblecloak/b', version: '1.0.0', private: true })
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const COMPLETE = [...REQUIRED_ENTRIES, 'package/dist/index.js'];

describe('missingEntries', () => {
  it('names each required entry a tarball lacks', () => {
    expect(missingEntries(COMPLETE)).toEqual([]);
    expect(missingEntries(['package/package.json'])).toEqual([
      'package/README.md',
      'package/LICENSE',
      'package/NOTICE',
    ]);
  });
});

describe('packAll', () => {
  it('packs each public package, and only those, then verifies the tarballs', () => {
    const packed: string[] = [];
    const tarballs = packAll(
      root,
      (command, args, cwd) => {
        packed.push(`${command} ${args.join(' ')} @ ${cwd.slice(root.length)}`);
        writeFileSync(join(root, 'artifacts', 'noblecloak-a-1.0.0.tgz'), '');
        return 0;
      },
      () => COMPLETE
    );
    expect(packed).toEqual([`bun pm pack --destination ${join(root, 'artifacts')} @ /packages/a`]);
    expect(tarballs).toEqual([join(root, 'artifacts', 'noblecloak-a-1.0.0.tgz')]);
  });

  it('throws when the pack command fails', () => {
    expect(() =>
      packAll(
        root,
        () => 2,
        () => COMPLETE
      )
    ).toThrow('bun pm pack failed for @noblecloak/a (exit 2)');
  });

  it('throws when a tarball lacks the licence text', () => {
    expect(() =>
      packAll(
        root,
        () => {
          writeFileSync(join(root, 'artifacts', 'noblecloak-a-1.0.0.tgz'), '');
          return 0;
        },
        () => ['package/package.json']
      )
    ).toThrow(
      'noblecloak-a-1.0.0.tgz is missing package/README.md\nnoblecloak-a-1.0.0.tgz is missing package/LICENSE\nnoblecloak-a-1.0.0.tgz is missing package/NOTICE'
    );
  });
});

describe('verifyTarballs', () => {
  it('throws for a missing directory and for a directory with no tarball', () => {
    expect(() => verifyTarballs(join(root, 'nope'))).toThrow(/does not exist/);
    mkdirSync(join(root, 'artifacts'));
    expect(() => verifyTarballs(join(root, 'artifacts'))).toThrow(/holds no \.tgz files/);
  });
});
