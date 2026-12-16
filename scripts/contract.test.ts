import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CONTRACT_CONSUMERS, CONTRACT_PACKAGES, checkContract } from './contract.js';

const ROOT = resolve(import.meta.dirname, '..');

type Json = Record<string, unknown>;
const read = (root: string, file: string): Json =>
  JSON.parse(readFileSync(join(root, file), 'utf8')) as Json;

describe('the contract pair of this repository', () => {
  it('is one pair in contract.json, the manifests and node_modules, with nothing vendored', () => {
    expect(checkContract(ROOT)).toEqual([]);
  });

  it('is the registry pair labelled contract revision 21, whose spec ships the rev17 claude_agent_sdk scenario', () => {
    expect(read(ROOT, 'contract.json')).toEqual({
      phase: 'registry',
      contractRevision: 'contract-v1-rev21',
      packages: {
        '@noblecloak/client': { version: '0.18.0', range: '>=0.17.0 <0.19.0' },
        '@noblecloak/spec': { version: '0.15.0' },
      },
    });
  });

  it('keeps the rev 20 floor: the adapter accepts client 0.17.x and 0.18.x, and the package tests run on 0.18.0', () => {
    const manifest = read(ROOT, 'packages/claude-agent-sdk/package.json');
    expect((manifest.dependencies as Json)['@noblecloak/client']).toBe('>=0.17.0 <0.19.0');
    expect((manifest.devDependencies as Json)['@noblecloak/client']).toBe('0.18.0');
    expect((manifest.devDependencies as Json)['@noblecloak/spec']).toBe('0.15.0');
  });

  it('is installed from the spec package that ships the claude_agent_sdk scenario', () => {
    const scenario = join(
      ROOT,
      'node_modules',
      '@noblecloak',
      'spec',
      'scenarios',
      '34-rev17-claude-agent-sdk.yaml'
    );
    expect(readFileSync(scenario, 'utf8')).toContain('claude_agent_sdk');
  });

  it('has one consumer that declares a range: the published adapter, for the client it depends on', () => {
    expect(CONTRACT_CONSUMERS.filter((consumer) => consumer.declares === 'range')).toEqual([
      {
        dir: 'packages/claude-agent-sdk',
        name: '@noblecloak/client',
        field: 'dependencies',
        declares: 'range',
      },
    ]);
  });

  it('names the pair under the @noblecloak scope only', () => {
    for (const name of CONTRACT_PACKAGES) expect(name.startsWith('@noblecloak/'), name).toBe(true);
  });
});

// A scratch tree that satisfies the check, so each test breaks exactly one thing.
describe('what checkContract refuses', () => {
  let tree: string;

  const write = (file: string, value: unknown): void => {
    const path = join(tree, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
  };
  const update = (file: string, change: (json: Json) => void): void => {
    const json = read(tree, file);
    change(json);
    write(file, json);
  };

  beforeEach(() => {
    tree = mkdtempSync(join(tmpdir(), 'contract-fixture-'));
    write('contract.json', {
      phase: 'registry',
      contractRevision: 'contract-v1-rev19',
      packages: {
        '@noblecloak/client': { version: '0.16.0', range: '>=0.16.0 <0.17.0' },
        '@noblecloak/spec': { version: '0.13.0' },
      },
    });
    write('package.json', {
      name: 'fixture',
      private: true,
      license: 'Apache-2.0',
      workspaces: ['packages/*', 'examples/*'],
    });
    write('examples/claude-agent-sdk-approvals/package.json', {
      name: '@noblecloak/example-claude-agent-sdk-approvals',
      version: '0.0.0',
      private: true,
      license: 'Apache-2.0',
      dependencies: { '@noblecloak/spec': '0.13.0' },
    });
    write('packages/claude-agent-sdk/package.json', {
      name: '@noblecloak/claude-agent-sdk',
      version: '0.0.0',
      license: 'Apache-2.0',
      dependencies: { '@noblecloak/client': '>=0.16.0 <0.17.0' },
      devDependencies: { '@noblecloak/client': '0.16.0', '@noblecloak/spec': '0.13.0' },
    });
    write('node_modules/@noblecloak/client/package.json', {
      name: '@noblecloak/client',
      version: '0.16.0',
    });
    write('node_modules/@noblecloak/spec/package.json', {
      name: '@noblecloak/spec',
      version: '0.13.0',
    });
  });

  afterEach(() => {
    rmSync(tree, { recursive: true, force: true });
  });

  it('accepts the fixture it starts from', () => {
    expect(checkContract(tree)).toEqual([]);
  });

  it('refuses a manifest that names a different spec version than contract.json', () => {
    update('packages/claude-agent-sdk/package.json', (json) => {
      json.devDependencies = { '@noblecloak/client': '0.16.0', '@noblecloak/spec': '0.12.5' };
    });
    expect(checkContract(tree)).toEqual([
      'packages/claude-agent-sdk/package.json: devDependencies.@noblecloak/spec is 0.12.5, not 0.13.0',
    ]);
  });

  it('refuses a package whose tests are not pinned to the recorded client version', () => {
    update('packages/claude-agent-sdk/package.json', (json) => {
      json.devDependencies = { '@noblecloak/client': '0.15.0', '@noblecloak/spec': '0.13.0' };
    });
    expect(checkContract(tree)).toEqual([
      'packages/claude-agent-sdk/package.json: devDependencies.@noblecloak/client is 0.15.0, not 0.16.0',
    ]);
    update('packages/claude-agent-sdk/package.json', (json) => {
      json.devDependencies = { '@noblecloak/spec': '0.13.0' };
    });
    expect(checkContract(tree)).toEqual([
      'packages/claude-agent-sdk/package.json: devDependencies.@noblecloak/client is missing, not 0.16.0',
    ]);
  });

  it('refuses a client range in the manifest that is not the recorded range', () => {
    update('packages/claude-agent-sdk/package.json', (json) => {
      json.dependencies = { '@noblecloak/client': '^0.16.0' };
    });
    expect(checkContract(tree)).toEqual([
      'packages/claude-agent-sdk/package.json: dependencies.@noblecloak/client is ^0.16.0, not >=0.16.0 <0.17.0',
    ]);
  });

  it('refuses an installed version that is not the recorded one', () => {
    write('node_modules/@noblecloak/client/package.json', {
      name: '@noblecloak/client',
      version: '0.16.1',
    });
    expect(checkContract(tree)).toEqual([
      'node_modules/@noblecloak/client: installed 0.16.1, not 0.16.0',
    ]);
  });

  it('refuses a recorded version outside its recorded range', () => {
    update('contract.json', (json) => {
      (json.packages as Json)['@noblecloak/client'] = {
        version: '0.17.0',
        range: '>=0.16.0 <0.17.0',
      };
    });
    expect(checkContract(tree)).toContain(
      'contract.json: @noblecloak/client is at 0.17.0, outside its range >=0.16.0 <0.17.0'
    );
  });

  it('refuses a recorded range that is not >=x.y.z <a.b.c, and a range no consumer declares', () => {
    update('contract.json', (json) => {
      (json.packages as Json)['@noblecloak/client'] = { version: '0.16.0', range: '^0.16.0' };
      (json.packages as Json)['@noblecloak/spec'] = {
        version: '0.13.0',
        range: '>=0.13.0 <0.14.0',
      };
    });
    const problems = checkContract(tree);
    expect(problems).toContain(
      'contract.json: @noblecloak/client has the range "^0.16.0", not >=x.y.z <a.b.c'
    );
    expect(problems).toContain(
      'contract.json: @noblecloak/spec has a range, and no consumer declares one'
    );
  });

  it('refuses a contract.json that drops the range the adapter declares', () => {
    update('contract.json', (json) => {
      (json.packages as Json)['@noblecloak/client'] = { version: '0.16.0' };
    });
    expect(checkContract(tree)).toContain(
      'contract.json: @noblecloak/client has no range, and a consumer declares one'
    );
  });

  it('refuses a phase other than registry, a bad revision label and a package outside the pair', () => {
    write('contract.json', {
      phase: 'vendored',
      contractRevision: 'rev19',
      packages: {
        '@noblecloak/client': { version: '0.16.0', range: '>=0.16.0 <0.17.0' },
        '@other/spec': { version: '0.13.0' },
      },
    });
    expect(checkContract(tree)).toEqual([
      'contract.json: phase is vendored, not registry',
      'contract.json: contractRevision is rev19, not contract-v<major>-rev<n>',
      'contract.json: lists @noblecloak/client, @other/spec, not @noblecloak/client, @noblecloak/spec',
    ]);
  });

  it('refuses a version that is not exact', () => {
    update('contract.json', (json) => {
      (json.packages as Json)['@noblecloak/spec'] = { version: '^0.13.0' };
    });
    expect(checkContract(tree)).toContain(
      'contract.json: @noblecloak/spec is at "^0.13.0", not an exact version'
    );
  });

  it('refuses the root naming a contract package', () => {
    update('package.json', (json) => {
      json.devDependencies = { '@noblecloak/spec': '0.13.0' };
    });
    expect(checkContract(tree)).toEqual([
      'package.json: devDependencies.@noblecloak/spec; the root names no contract package',
    ]);
  });

  it('refuses an overrides block, a resolutions block and a file: dependency', () => {
    update('package.json', (json) => {
      json.overrides = { '@noblecloak/client': '0.1.0' };
    });
    update('packages/claude-agent-sdk/package.json', (json) => {
      json.resolutions = {};
      json.dependencies = {
        '@noblecloak/client': '>=0.16.0 <0.17.0',
        local: 'file:../elsewhere',
      };
    });
    expect(checkContract(tree)).toEqual([
      'package.json: has overrides; nothing is redirected',
      'packages/claude-agent-sdk/package.json: has resolutions; nothing is redirected',
      'packages/claude-agent-sdk/package.json: dependencies.local is file:../elsewhere, a path dependency',
    ]);
  });

  it('refuses a vendor directory', () => {
    write('vendor/SHA256SUMS', 'x\n');
    expect(checkContract(tree)).toEqual([
      'vendor/: exists; nothing is vendored in the registry phase',
    ]);
  });

  it('refuses a consumer manifest that stops naming its contract package', () => {
    update('packages/claude-agent-sdk/package.json', (json) => {
      json.devDependencies = { '@noblecloak/client': '0.16.0' };
    });
    expect(checkContract(tree)).toEqual([
      'packages/claude-agent-sdk/package.json: devDependencies.@noblecloak/spec is missing, not 0.13.0',
    ]);
  });

  it('refuses a missing consumer manifest', () => {
    rmSync(join(tree, 'packages'), { recursive: true });
    expect(checkContract(tree)).toEqual([
      'packages/claude-agent-sdk/package.json: missing; it names @noblecloak/client',
      'packages/claude-agent-sdk/package.json: missing; it names @noblecloak/client',
      'packages/claude-agent-sdk/package.json: missing; it names @noblecloak/spec',
    ]);
  });

  it('refuses the example that stops naming the spec package', () => {
    update('examples/claude-agent-sdk-approvals/package.json', (json) => {
      json.dependencies = {};
    });
    expect(checkContract(tree)).toEqual([
      'examples/claude-agent-sdk-approvals/package.json: dependencies.@noblecloak/spec is missing, not 0.13.0',
    ]);
  });
});
