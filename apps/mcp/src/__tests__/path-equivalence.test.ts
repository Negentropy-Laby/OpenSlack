import { describe, expect, it } from 'vitest';
import { sameGovernedPath } from '../path-equivalence.js';

describe('sameGovernedPath', () => {
  it('compares POSIX paths exactly', () => {
    expect(sameGovernedPath('/var/lib/openslack', '/var/lib/openslack', 'linux')).toBe(true);
    expect(sameGovernedPath('/var/lib/OpenSlack', '/var/lib/openslack', 'linux')).toBe(false);
  });
  it('normalizes Windows case, separators, and extended-length prefixes', () => {
    expect(sameGovernedPath('C:\\Work\\OpenSlack', 'c:/work/openslack', 'win32')).toBe(true);
    expect(sameGovernedPath('\\\\?\\C:\\Work\\OpenSlack', 'C:\\Work\\OPENSLACK', 'win32')).toBe(
      true,
    );
    expect(sameGovernedPath('C:\\Work\\OpenSlack', 'C:\\Work\\Other', 'win32')).toBe(false);
  });
});
