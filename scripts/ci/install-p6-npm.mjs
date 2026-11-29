import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Invoked by npm run so the bootstrap CLI is the one selected by setup-node on both OSes.
const { npm_execpath: bootstrap, RUNNER_TEMP: runnerTemp, GITHUB_PATH: githubPath } = process.env;
if (!bootstrap || !runnerTemp || !githubPath) throw new Error('Expected npm run on a CI runner');
const target = mkdtempSync(join(runnerTemp, 'p6-npm-'));
for (const file of ['package.json', 'package-lock.json']) {
  copyFileSync(new URL('./p6-npm/' + file, import.meta.url), join(target, file));
}
execFileSync(
  process.execPath,
  [
    bootstrap,
    'ci',
    '--registry=https://registry.npmjs.org',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
  ],
  { cwd: target, stdio: 'inherit' },
);
const expected = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')).dependencies.npm;
const installed = execFileSync(
  process.execPath,
  [join(target, 'node_modules/npm/bin/npm-cli.js'), '--version'],
  { encoding: 'utf8' },
).trim();
if (installed !== expected) throw new Error('Installed P6 npm differs from the lock');
appendFileSync(githubPath, join(target, 'node_modules', '.bin') + '\n');
