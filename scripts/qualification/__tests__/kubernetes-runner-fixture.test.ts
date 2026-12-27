import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve('scripts/qualification/kubernetes-runner-fixture.ts');
const roots: string[] = [];

function runFixture(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx/esm', script, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Kubernetes runner qualification fixture', () => {
  it('stages the worker layout and allows a resume staging in the same roots', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'openslack-k8s-runner-fixture-')));
    roots.push(root);
    const workspaceRoot = join(root, 'workspace');
    const descriptorRoot = join(root, 'descriptor-state');
    const common = [
      '--workspace-root',
      workspaceRoot,
      '--descriptor-root',
      descriptorRoot,
      '--run-id',
      'run-qualification',
      '--workspace-id',
      'workspace.demo',
      '--build',
      'a'.repeat(64),
      '--scenario',
      'checkpoint',
    ];
    const first = runFixture(...common);
    expect(first.status, first.stderr).toBe(0);
    const initial = JSON.parse(first.stdout) as Record<string, any>;
    expect(initial.workspaceId).toBe('workspace.demo');
    expect(initial.descriptorRoot).toBe(descriptorRoot);
    expect(initial.descriptorRef).toContain('run-qualification.checkpoint.g0');
    expect(
      existsSync(join(workspaceRoot, '.openslack', 'workflows', 'k8s-runner-fixture.mjs')),
    ).toBe(true);
    const initialDescriptor = join(descriptorRoot, 'descriptors', initial.descriptorFile!);
    const initialMetadata = readFileSync(join(descriptorRoot, 'metadata.json'), 'utf8');
    expect(existsSync(initialDescriptor)).toBe(true);

    const resume = runFixture(...common, '--resume-generation', '1', '--revision', '3');
    expect(resume.status, resume.stderr).toBe(0);
    const resumed = JSON.parse(resume.stdout) as Record<string, any>;
    expect(resumed.descriptorRef).not.toBe(initial.descriptorRef);
    expect(resumed.descriptorRef).toContain('run-qualification.checkpoint.g1.r3');
    expect(resumed.descriptorHash).not.toBe(initial.descriptorHash);
    expect(resumed.runRevision).toBe(3);
    expect(existsSync(initialDescriptor)).toBe(true);
    expect(readFileSync(join(descriptorRoot, 'metadata.json'), 'utf8')).not.toBe(initialMetadata);
    expect(existsSync(join(descriptorRoot, 'descriptors', resumed.descriptorFile!))).toBe(true);

    const retry = runFixture(...common, '--resume-generation', '1', '--revision', '3');
    expect(retry.status, retry.stderr).toBe(0);
    const retried = JSON.parse(retry.stdout) as Record<string, any>;
    expect(retried.descriptorRef).not.toBe(resumed.descriptorRef);
    expect(existsSync(join(descriptorRoot, 'descriptors', retried.descriptorFile!))).toBe(true);
  });

  it('rejects the old single-output layout instead of silently staging the wrong paths', () => {
    const result = runFixture('/tmp/output', 'run-qualification', 'a'.repeat(64));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('usage: kubernetes-runner-fixture.ts --workspace-root');
  });
});
