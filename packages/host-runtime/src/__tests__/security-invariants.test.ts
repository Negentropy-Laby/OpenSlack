import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

describe('host runtime security invariants', () => {
  it('does not depend on DSH packages or third-party plugin loader features', () => {
    const source = files(sourceRoot)
      .filter((file) => file.endsWith('.ts') && !file.includes('__tests__'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    expect(source).not.toContain('@deepseek-ai/');
    expect(source).not.toContain('chokidar');
    expect(source).not.toContain('node:vm');
    expect(source).not.toContain('pnpm add');
    expect(source).not.toContain('fs.watch');
  });

  it('does not make workspace or installed plugin manifests executable', () => {
    const source = readFileSync(join(sourceRoot, 'runtime.ts'), 'utf8');
    expect(source).not.toContain('openslack.plugin.v1');
    expect(source).not.toContain('import(');
    expect(source).not.toContain('require(');
    expect(source).not.toContain('process.env');
  });
});
