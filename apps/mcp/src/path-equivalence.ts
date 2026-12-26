import { posix, win32 } from 'node:path';

/**
 * Compare filesystem paths using platform semantics. On Windows, realpath
 * expands 8.3 short names and normalizes separator/case; comparison must be
 * case-insensitive and tolerate the \\?\ extended-length prefix. POSIX paths
 * remain byte-exact. Callers comparing an existing root pass its realpath.
 */
export function sameGovernedPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return posix.resolve(left) === posix.resolve(right);
  const normalize = (value: string) => {
    const withoutExtendedPrefix = value.startsWith('\\\\?\\') ? value.slice(4) : value;
    return win32
      .resolve(withoutExtendedPrefix)
      .replace(/[\\/]+$/u, '')
      .toLowerCase();
  };
  return normalize(left) === normalize(right);
}
