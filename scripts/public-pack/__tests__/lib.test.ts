import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PUBLIC_VERSION,
  canonicalDirectoryManifest,
  resolveWindowsNpmCli,
  stageManifest,
  validatePublicManifest,
} from '../lib.js';

const roots: string[] = [];
const definition = { name: '@openslack/plugin-host', directory: 'packages/plugin-host' };

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function validManifest(): Record<string, unknown> {
  return {
    name: definition.name,
    version: PUBLIC_VERSION,
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    files: ['dist', 'README.md', 'LICENSE', 'NOTICE'],
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
    engines: { node: '>=22.0.0' },
    repository: {
      type: 'git',
      url: 'git+https://github.com/Negentropy-Laby/OpenSlack.git',
      directory: definition.directory,
    },
    license: 'Apache-2.0',
    publishConfig: { access: 'public' },
    scripts: { test: 'vitest run' },
    dependencies: { '@openslack/plugin-api': 'workspace:*' },
  };
}

describe('Windows npm selection', () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'public pack & npm '));
    roots.push(root);
    const shim = join(root, 'shim');
    mkdirSync(shim);
    writeFileSync(join(shim, 'npm.cmd'), String.raw`%~dp0\node_modules\npm\bin\npm-cli.js`);
    return {
      root,
      shim,
      env: {
        PATH: [shim, dirname(process.execPath)].join(delimiter),
        SystemRoot: process.env.SystemRoot,
      },
    };
  }

  it('honors the official prefix lookup and falls back when the prefix has no npm', () => {
    const { root, shim, env } = fixture();
    const bin = join(shim, 'node_modules/npm/bin');
    const prefix = join(root, 'global prefix');
    const override = join(prefix, 'node_modules/npm/bin/npm-cli.js');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'npm-cli.js'), '');
    writeFileSync(join(bin, 'npm-prefix.js'), 'console.log(process.env.npm_config_prefix);');
    vi.stubEnv('npm_config_prefix', prefix);
    try {
      expect(resolveWindowsNpmCli(root, env)).toBe(join(bin, 'npm-cli.js'));
      mkdirSync(dirname(override), { recursive: true });
      writeFileSync(override, '');
      expect(resolveWindowsNpmCli(root, env)).toBe(override);
      writeFileSync(join(bin, 'npm-prefix.js'), 'process.exit(1);');
      expect(() => resolveWindowsNpmCli(root, env)).toThrow(/Cannot determine the global prefix/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('resolves a package-manager bin shim and rejects an incomplete installation', () => {
    const { root, shim, env } = fixture();
    expect(() => resolveWindowsNpmCli(root, env)).toThrow(/Cannot locate npm-cli/);
    writeFileSync(join(shim, 'npm.cmd'), '%dp0%/../npm/bin/npm-cli.js');
    const cli = join(shim, '../npm/bin/npm-cli.js');
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, '');
    expect(resolveWindowsNpmCli(root, env)).toBe(cli);
    expect(resolveWindowsNpmCli(root, { ...env, PATH: '"shim"' })).toBe(cli);
    writeFileSync(join(shim, 'npm.exe'), '');
    expect(() => resolveWindowsNpmCli(root, env)).toThrow(/Unsupported npm.exe/);
    expect(resolveWindowsNpmCli(root, { ...env, PATHEXT: '.CMD;.EXE' })).toBe(cli);
    rmSync(join(shim, 'npm.exe'));
    writeFileSync(join(shim, 'npm.cmd'), '%dp0%/node_modules/corepack/dist/npm.js');
    expect(() => resolveWindowsNpmCli(root, env)).toThrow(/Unsupported npm.cmd/);
  });
});

describe('public package contract', () => {
  it('rewrites workspace dependencies to the exact public version', () => {
    const staged = stageManifest(validManifest());
    expect(staged.dependencies).toEqual({ '@openslack/plugin-api': '0.2.0' });
    expect(staged.private).toBeUndefined();
  });

  it.each([
    ['private package', { private: true }, /remains private/],
    ['lifecycle script', { scripts: { install: 'node install.js' } }, /lifecycle script/],
    ['React dependency', { dependencies: { react: '^19.0.0' } }, /forbidden/],
    ['native dependency', { dependencies: { '@napi-rs/keyring': '1.3.0' } }, /forbidden/],
    [
      'unpublished runtime dependency',
      { dependencies: { '@openslack/kernel': 'workspace:*' } },
      /unexpected/,
    ],
  ])('rejects a malicious %s manifest', (_name, patch, expected) => {
    expect(() => validatePublicManifest({ ...validManifest(), ...patch }, definition)).toThrow(
      expected,
    );
  });

  it('creates a sorted canonical manifest with content hashes', () => {
    const root = mkdtempSync(join(tmpdir(), 'openslack-public-pack-'));
    roots.push(root);
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'z.js'), 'z\n');
    writeFileSync(join(root, 'a.txt'), 'a\n');
    expect(canonicalDirectoryManifest(root).map((entry) => entry.path)).toEqual([
      'a.txt',
      'dist/z.js',
    ]);
    expect(canonicalDirectoryManifest(root)[0]?.sha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('rejects symlinks from the canonical package tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'openslack-public-pack-'));
    roots.push(root);
    writeFileSync(join(root, 'target.txt'), 'target\n');
    try {
      symlinkSync(join(root, 'target.txt'), join(root, 'link.txt'), 'file');
    } catch {
      return;
    }
    expect(() => canonicalDirectoryManifest(root)).toThrow(/Symlink is forbidden/);
  });
});
