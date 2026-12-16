import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findViolations, runGuard } from './check-private-deps.js';

const CLEAN_PACKAGE = { name: '@noblecloak/fixture', license: 'Apache-2.0' };

let root: string;

function write(relativePath: string, content: unknown): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'guard-fixture-'));
  write('package.json', { name: 'fixture-root', private: true, license: 'Apache-2.0' });
  write('packages/a/package.json', CLEAN_PACKAGE);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('findViolations', () => {
  it('passes a clean workspace', () => {
    expect(findViolations(root)).toEqual([]);
  });

  it('passes this repository', () => {
    expect(findViolations(resolve(import.meta.dirname, '..'))).toEqual([]);
  });

  it.each(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])(
    'flags a dependency in %s that resolves from a foreign registry URL, and names the file and key',
    (field) => {
      write('packages/a/package.json', {
        ...CLEAN_PACKAGE,
        [field]: { '@acme-private/shared-auth': 'https://npm.pkg.github.com/download/x.tgz' },
      });
      expect(findViolations(root)).toEqual([
        {
          file: 'packages/a/package.json',
          key: `${field}.@acme-private/shared-auth`,
          kind: 'foreign-source-dependency',
        },
      ]);
    }
  );

  it.each([
    ['a git URL', 'git+https://example.com/acme/shared-auth.git'],
    ['a github: shorthand', 'github:acme/shared-auth'],
    ['a bare owner/repo shorthand', 'acme/shared-auth#v1'],
    ['an npm: alias to a tarball URL', 'npm:https://example.com/shared-auth-1.0.0.tgz'],
    ['a file: path that leaves the tree', 'file:../../../outside/shared-auth-1.0.0.tgz'],
    ['a link: path that leaves the tree', 'link:/somewhere/else'],
    ['a file: tarball inside the tree', 'file:../../vendor/shared-auth-1.0.0.tgz'],
    ['a link: path inside the tree', 'link:../b'],
    ['an npm: alias to a file: path', 'npm:file:../b'],
  ])('flags %s', (_label, spec) => {
    write('packages/a/package.json', { ...CLEAN_PACKAGE, dependencies: { 'shared-auth': spec } });
    expect(findViolations(root)).toEqual([
      {
        file: 'packages/a/package.json',
        key: 'dependencies.shared-auth',
        kind: 'foreign-source-dependency',
      },
    ]);
  });

  it.each([
    ['a registry version', '1.0.0'],
    ['a registry range', '^1.0.0'],
    ['a bounded range', '>=0.16.0 <0.17.0'],
    ['an npm: alias to a registry package', 'npm:@acme/shared-auth@1.0.0'],
    ['a workspace link', 'workspace:*'],
  ])('passes %s', (_label, spec) => {
    write('packages/a/package.json', { ...CLEAN_PACKAGE, dependencies: { 'shared-auth': spec } });
    expect(findViolations(root)).toEqual([]);
  });

  it('flags a scope mapped to a registry in an .npmrc, even the public one', () => {
    write('packages/a/.npmrc', '@acme-private:registry=https://npm.pkg.github.com\n');
    expect(findViolations(root)).toEqual([
      { file: 'packages/a/.npmrc', key: 'line 1', kind: 'foreign-registry' },
    ]);
    write('packages/a/.npmrc', '@acme:registry=https://registry.npmjs.org\n');
    expect(findViolations(root)).toEqual([
      { file: 'packages/a/.npmrc', key: 'line 1', kind: 'foreign-registry' },
    ]);
  });

  it('flags an environment-expanded key and an unscoped registry setting in an .npmrc', () => {
    write('.npmrc', '${SCOPE}=${REGISTRY}\nregistry=${REGISTRY}\n');
    expect(findViolations(root)).toEqual([
      { file: '.npmrc', key: 'line 1', kind: 'foreign-registry' },
      { file: '.npmrc', key: 'line 2', kind: 'foreign-registry' },
    ]);
  });

  it.each([
    '_authToken=abc',
    '//registry.npmjs.org/:_authToken=${TOKEN}',
    '_password=abc',
    '_auth=abc',
  ])('flags the credential line %s in an .npmrc', (line) => {
    write('.npmrc', `${line}\n`);
    expect(findViolations(root)).toEqual([
      { file: '.npmrc', key: 'line 1', kind: 'npm-auth-token' },
    ]);
  });

  it('flags a tarball URL, a git source and a file: tarball in bun.lock', () => {
    write(
      'bun.lock',
      [
        '{',
        '  "packages": {',
        '    "@acme-private/shared-auth": ["@acme-private/shared-auth@1.0.0", "https://npm.pkg.github.com/download/x.tgz", {}],',
        '    "zod": ["zod@4.0.0", "", {}, "sha512-x"],',
        '    "left-pad": ["left-pad@github:acme/left-pad#abc", {}],',
        '    "shared-types": ["shared-types@file:../../vendor/shared-types-0.10.0.tgz", {}],',
        '  },',
        '}',
      ].join('\n')
    );
    expect(findViolations(root)).toEqual([
      { file: 'bun.lock', key: 'line 3', kind: 'foreign-source-dependency' },
      { file: 'bun.lock', key: 'line 5', kind: 'foreign-source-dependency' },
      { file: 'bun.lock', key: 'line 6', kind: 'foreign-source-dependency' },
    ]);
  });

  it('passes a bun.lock that only names public packages and workspaces', () => {
    write(
      'bun.lock',
      [
        '{',
        '  "packages": {',
        '    "zod": ["zod@4.0.0", "", {}, "sha512-x"],',
        '    "@noblecloak/repo-scripts": ["@noblecloak/repo-scripts@workspace:scripts"],',
        '  },',
        '}',
        '',
      ].join('\n')
    );
    expect(findViolations(root)).toEqual([]);
  });

  it('flags a scope mapped in bunfig.toml, and passes the public registry', () => {
    write('bunfig.toml', '[install.scopes]\nacme-private = "https://npm.pkg.github.com"\n');
    expect(findViolations(root)).toEqual([
      { file: 'bunfig.toml', key: 'line 1', kind: 'foreign-registry' },
      { file: 'bunfig.toml', key: 'line 2', kind: 'foreign-registry' },
    ]);
    write('bunfig.toml', '[install]\nregistry = "https://registry.npmjs.org"\n');
    expect(findViolations(root)).toEqual([]);
  });

  it('flags a username, a password and a token in bunfig.toml', () => {
    write('bunfig.toml', '[install]\nusername = "a"\npassword = "b"\ntoken = "c"\n');
    expect(findViolations(root)).toEqual([
      { file: 'bunfig.toml', key: 'line 2', kind: 'npm-auth-token' },
      { file: 'bunfig.toml', key: 'line 3', kind: 'npm-auth-token' },
      { file: 'bunfig.toml', key: 'line 4', kind: 'npm-auth-token' },
    ]);
  });

  it('flags a foreign registry in publishConfig.registry', () => {
    write('packages/a/package.json', {
      ...CLEAN_PACKAGE,
      publishConfig: { registry: 'https://npm.pkg.github.com' },
    });
    expect(findViolations(root)).toEqual([
      {
        file: 'packages/a/package.json',
        key: 'publishConfig.registry',
        kind: 'foreign-registry',
      },
    ]);
  });

  it('flags a package whose license is not Apache-2.0, and a manifest that is not JSON', () => {
    write('packages/a/package.json', { name: '@noblecloak/fixture', license: 'MIT' });
    write('packages/b/package.json', '{ not json');
    expect(findViolations(root)).toEqual([
      { file: 'packages/a/package.json', key: 'license', kind: 'missing-apache-license' },
      { file: 'packages/b/package.json', key: '(file)', kind: 'unreadable-package-json' },
    ]);
  });

  it('skips node_modules', () => {
    write('node_modules/x/package.json', { name: 'x', license: 'MIT' });
    expect(findViolations(root)).toEqual([]);
  });
});

describe('no registry mapping and no credential, the contract scope included', () => {
  const MAPPING = '@noblecloak:registry=https://registry.npmjs.org';
  const GITHUB_MAPPING = '@noblecloak:registry=https://npm.pkg.github.com';
  const AUTH = '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}';
  const BUNFIG_MAPPING =
    '"@noblecloak" = { url = "https://npm.pkg.github.com", token = "$NODE_AUTH_TOKEN" }';

  beforeEach(() => {
    write('contract.json', {
      packages: { '@noblecloak/client': { version: '1.0.0' }, '@noblecloak/spec': {} },
    });
  });

  it('flags a mapping of the contract scope to the GitHub registry in the root .npmrc, with its token line', () => {
    write('.npmrc', `${GITHUB_MAPPING}\n${AUTH}\n`);
    expect(findViolations(root)).toEqual([
      { file: '.npmrc', key: 'line 1', kind: 'foreign-registry' },
      { file: '.npmrc', key: 'line 2', kind: 'npm-auth-token' },
    ]);
  });

  it.each([
    ['an environment variable', 'registry=${NPM_REGISTRY}'],
    ['a bare host', 'registry=registry.npmjs.org'],
    ['a plain-http URL', 'registry=http://registry.npmjs.org'],
    ['an empty value', 'registry='],
  ])('flags an unscoped registry setting whose value is %s', (_label, line) => {
    write('.npmrc', `${line}\n`);
    expect(findViolations(root)).toEqual([
      { file: '.npmrc', key: 'line 1', kind: 'foreign-registry' },
    ]);
  });

  it.each(['registry=https://registry.npmjs.org', 'registry=https://registry.npmjs.org/'])(
    'passes the public registry as the unscoped registry setting (%s)',
    (line) => {
      write('.npmrc', `${line}\n`);
      expect(findViolations(root)).toEqual([]);
    }
  );

  it('flags a bunfig.toml registry set from an environment variable', () => {
    write('bunfig.toml', '[install]\nregistry = "$NPM_REGISTRY"\n');
    expect(findViolations(root)).toEqual([
      { file: 'bunfig.toml', key: 'line 2', kind: 'foreign-registry' },
    ]);
  });

  it('flags a mapping of the contract scope even to the public registry', () => {
    write('.npmrc', `${MAPPING}\n`);
    expect(findViolations(root)).toEqual([
      { file: '.npmrc', key: 'line 1', kind: 'foreign-registry' },
    ]);
  });

  it.each([
    [
      'an inline-table scope mapping',
      '[install.scopes]\nnoblecloak = { url = "https://registry.npmjs.org" }\n',
      1,
    ],
    [
      'a string scope mapping to the public registry',
      '[install.scopes]\nnoblecloak = "https://registry.npmjs.org"\n',
      1,
    ],
    ['an [install.registry] table', '[install.registry]\nurl = "https://registry.npmjs.org"\n', 1],
    ['an install.registry dotted key', 'install.registry = "https://registry.npmjs.org"\n', 1],
    [
      'an install.scopes dotted key',
      'install.scopes.noblecloak = "https://registry.npmjs.org"\n',
      1,
    ],
    [
      'a scopes key inside [install]',
      '[install]\nscopes = { noblecloak = "https://registry.npmjs.org" }\n',
      2,
    ],
    [
      'a bare quoted-scope mapping outside any scopes table',
      '"@noblecloak" = "https://registry.npmjs.org"\n',
      1,
    ],
  ])('flags %s in a bunfig.toml', (_label, text, line) => {
    write('bunfig.toml', text);
    expect(findViolations(root)[0]).toEqual({
      file: 'bunfig.toml',
      key: `line ${String(line)}`,
      kind: 'foreign-registry',
    });
  });

  it('passes a bunfig.toml with only the public registry and no table', () => {
    write(
      'bunfig.toml',
      '[install]\nlinker = "hoisted"\nregistry = "https://registry.npmjs.org"\n'
    );
    expect(findViolations(root)).toEqual([]);
  });

  it.each([
    '${K}=${V}',
    '@noblecloak:${X}=https://registry.npmjs.org',
    '${SCOPE}:registry=https://registry.npmjs.org',
  ])('flags an .npmrc key that holds an environment expansion (%s)', (line) => {
    write('.npmrc', `${line}\n`);
    expect(findViolations(root)).toEqual([
      { file: '.npmrc', key: 'line 1', kind: 'foreign-registry' },
    ]);
  });

  it('flags the mapping with its token in the root bunfig.toml', () => {
    write('bunfig.toml', `[install]\nlinker = "hoisted"\n\n[install.scopes]\n${BUNFIG_MAPPING}\n`);
    expect(findViolations(root)).toEqual([
      { file: 'bunfig.toml', key: 'line 4', kind: 'foreign-registry' },
      { file: 'bunfig.toml', key: 'line 5', kind: 'npm-auth-token' },
      { file: 'bunfig.toml', key: 'line 5', kind: 'foreign-registry' },
    ]);
  });

  it.each([
    ['a literal token', '//registry.npmjs.org/:_authToken=npm_literal'],
    ['an environment token', '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}'],
    ['a basic-auth line', '//registry.npmjs.org/:_auth=dXNlcjpwYXNz'],
    ['a password line', '//registry.npmjs.org/:_password=cGFzcw=='],
  ])('flags %s in the root .npmrc', (_label, line) => {
    write('.npmrc', `${line}\n`);
    expect(findViolations(root)).toEqual([
      { file: '.npmrc', key: 'line 1', kind: 'npm-auth-token' },
    ]);
  });

  it('flags a bun.lock entry whose tarball is on the GitHub registry, even for a contract-scope package', () => {
    write(
      'bun.lock',
      [
        '{',
        '  "packages": {',
        '    "@noblecloak/client": ["@noblecloak/client@1.0.0", "https://npm.pkg.github.com/download/@noblecloak/client/1.0.0/abc", {}, "sha512-x"],',
        '  },',
        '}',
      ].join('\n')
    );
    expect(findViolations(root)).toEqual([
      { file: 'bun.lock', key: 'line 3', kind: 'foreign-source-dependency' },
    ]);
  });

  it('passes a bun.lock entry for a contract-scope package resolved from the public registry', () => {
    write(
      'bun.lock',
      [
        '{',
        '  "packages": {',
        '    "@noblecloak/client": ["@noblecloak/client@1.0.0", "", {}, "sha512-x"],',
        '  },',
        '}',
      ].join('\n')
    );
    expect(findViolations(root)).toEqual([]);
  });

  it('flags a lock entry bun resolved as a path, and passes a workspace entry', () => {
    write(
      'bun.lock',
      [
        '{',
        '  "packages": {',
        '    "@noblecloak/client": ["@noblecloak/client@./vendor/client-1.0.0.tgz", {}, "sha512-x"],',
        '    "@noblecloak/a": ["@noblecloak/a@workspace:packages/a"],',
        '    "string-width-cjs": ["string-width@4.2.3", "", {}, "sha512-x"],',
        '    "nameless": ["nameless", {}],',
        '  },',
        '}',
      ].join('\n')
    );
    expect(findViolations(root)).toEqual([
      { file: 'bun.lock', key: 'line 3', kind: 'foreign-source-dependency' },
      { file: 'bun.lock', key: 'line 6', kind: 'foreign-source-dependency' },
    ]);
  });
});

describe('runGuard', () => {
  it('prints OK and returns 0 for a clean tree', () => {
    const lines: string[] = [];
    expect(runGuard(root, (line) => lines.push(line))).toBe(0);
    expect(lines).toEqual(['private-dependency guard: OK (2 package.json files checked)']);
  });

  it('prints one line per violation and returns 1', () => {
    write('packages/a/package.json', {
      ...CLEAN_PACKAGE,
      dependencies: { x: 'file:../b' },
    });
    const lines: string[] = [];
    expect(runGuard(root, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual([
      'packages/a/package.json: dependencies.x — resolves from outside the public npm registry (registry.npmjs.org)',
      'private-dependency guard: 1 violation(s)',
    ]);
  });
});
