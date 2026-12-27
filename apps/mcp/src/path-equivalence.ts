import { realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';

function stripWindowsExtendedPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

export interface GovernedPathOptions {
  readonly platform?: NodeJS.Platform;
  /** Test seam matching fs.realpathSync.native semantics. */
  readonly realpath?: (value: string) => string;
}

/** Return the filesystem-canonical spelling when the path exists. */
export function canonicalGovernedPath(value: string, options: GovernedPathOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const candidate = platform === 'win32' ? stripWindowsExtendedPrefix(value) : value;
  const resolver =
    options.realpath ??
    (platform === process.platform ? (entry: string) => realpathSync.native(entry) : undefined);
  if (resolver === undefined) return candidate;
  try {
    return resolver(candidate);
  } catch {
    return candidate;
  }
}

function pathKey(value: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return posix.resolve(value);
  return win32
    .resolve(stripWindowsExtendedPrefix(value))
    .replace(/[\\/]+$/u, '')
    .toLowerCase();
}

/**
 * Compare two existing paths using platform semantics. Both sides pass through
 * realpath so Windows 8.3 short names and symlinked spelling normalize first.
 */
export function sameGovernedPath(
  left: string,
  right: string,
  options: NodeJS.Platform | GovernedPathOptions = process.platform,
): boolean {
  const resolvedOptions: GovernedPathOptions =
    typeof options === 'string' ? { platform: options } : options;
  const platform = resolvedOptions.platform ?? process.platform;
  // POSIX canonical-root checks must still reject symlinked ancestors, so only
  // Windows uses realpath here (to expand 8.3 aliases and normalize case).
  if (platform !== 'win32') return pathKey(left, platform) === pathKey(right, platform);
  const leftReal = canonicalGovernedPath(left, resolvedOptions);
  const rightReal = canonicalGovernedPath(right, resolvedOptions);
  return pathKey(leftReal, platform) === pathKey(rightReal, platform);
}
