import { describe, expect, it } from 'vitest';

import { compareVersions, inBoundedRange, parseBoundedRange } from './bounded-range.js';

describe('parseBoundedRange', () => {
  it('reads the floor and the ceiling of >=x.y.z <a.b.c', () => {
    expect(parseBoundedRange('>=0.16.0 <0.17.0')).toEqual({ floor: '0.16.0', ceiling: '0.17.0' });
  });

  it('is undefined for every other shape, and for a floor that is not below the ceiling', () => {
    for (const range of [
      '0.16.0',
      '^0.16.0',
      '~0.16.0',
      '>=0.16.0',
      '<0.17.0',
      '>=0.16.0  <0.17.0',
      '>=0.16.0 <0.17.0 ',
      '>=0.16.0 <=0.17.0',
      '>0.16.0 <0.17.0',
      '>=0.16.0 <0.17.0-rc.1',
      '>=0.16 <0.17',
      '>=0.17.0 <0.17.0',
      '>=0.17.1 <0.17.0',
      '*',
      '',
    ])
      expect(parseBoundedRange(range), range).toBeUndefined();
  });
});

describe('compareVersions', () => {
  it('orders by major, then minor, then patch, as numbers', () => {
    expect(compareVersions('0.16.0', '0.16.0')).toBe(0);
    expect(compareVersions('0.9.0', '0.10.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(compareVersions('0.16.2', '0.16.10')).toBeLessThan(0);
  });

  it('throws for a version that is not plain x.y.z', () => {
    expect(() => compareVersions('0.16.0-rc.1', '0.16.0')).toThrow(/not plain x\.y\.z versions/);
    expect(() => compareVersions('0.16.0', 'latest')).toThrow(/not plain x\.y\.z versions/);
  });
});

describe('inBoundedRange', () => {
  const range = { floor: '0.16.0', ceiling: '0.17.0' };

  it('holds the floor and everything below the ceiling', () => {
    for (const version of ['0.16.0', '0.16.1', '0.16.99'])
      expect(inBoundedRange(version, range), version).toBe(true);
  });

  it('excludes the ceiling, anything under the floor, and a pre-release', () => {
    for (const version of ['0.15.9', '0.17.0', '0.17.1', '1.0.0', '0.16.0-rc.1', 'latest'])
      expect(inBoundedRange(version, range), version).toBe(false);
  });
});
