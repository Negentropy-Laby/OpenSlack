import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PINNED_HELM_IMAGE, selectHelmInvocation } from '../../kubernetes/helm-command.mjs';

const repoRoot = resolve('.');
const qualify = join(repoRoot, 'scripts/kubernetes/qualify.sh');
const library = join(repoRoot, 'scripts/kubernetes/lib.sh');
const roots: string[] = [];

function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openslack-k8s-script-test-')));
  roots.push(root);
  return root;
}

function executable(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Kubernetes qualification scripts', () => {
  it('uses the digest-pinned Helm image unless HELM_BIN explicitly opts out', () => {
    const pinned = selectHelmInvocation(['template', 'release', 'chart'], {
      repoRoot: '/repo',
    });
    expect(pinned).toMatchObject({ command: 'docker', pinned: true });
    expect(pinned.args).toContain(PINNED_HELM_IMAGE);
    expect(pinned.args).toContain('/repo:/repo:ro');
    expect(pinned.args.slice(-3)).toEqual(['template', 'release', 'chart']);
    const explicit = selectHelmInvocation(['template', 'release', 'chart'], {
      repoRoot: '/repo',
      helmBin: '/opt/custom/helm',
    });
    expect(explicit).toEqual({
      command: '/opt/custom/helm',
      args: ['template', 'release', 'chart'],
      pinned: false,
    });
  });

  it('advertises every supported qualification profile', () => {
    const result = spawnSync('/bin/bash', [qualify], { encoding: 'utf8' });
    expect(result.status).toBe(2);
    for (const mode of [
      'foundation',
      'organization-graph',
      'workflow-control',
      'governance-control',
      'notification-delivery',
      'workflow-runner',
    ]) {
      expect(result.stderr).toContain(mode);
    }
  });

  it('keeps ADR-0008 provenance sources resolvable', () => {
    const adr = readFileSync(
      join(repoRoot, 'docs/architecture/adr/adr-0008-kubernetes-deployment-boundary.md'),
      'utf8',
    );
    const sourceBlock = /^sources:\n((?:  - .+\n)+)/mu.exec(adr)?.[1] ?? '';
    const sources = [...sourceBlock.matchAll(/^  - (.+)$/gmu)].map((match) => match[1]!);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources).not.toContain('docs/architecture/adr/adr-0007-workflow-driven-host-modules.md');
    for (const source of sources) {
      expect(existsSync(join(repoRoot, source)), source).toBe(true);
    }
  });

  it('uses explicit HELM_BIN first and absolute chart paths from an outside cwd', () => {
    const root = tempRoot();
    const bin = join(root, 'bin');
    const cwd = join(root, 'outside');
    const log = join(root, 'calls.log');
    mkdirSync(bin);
    mkdirSync(cwd);
    executable(join(bin, 'node'), 'printf "node|%s\\n" "$*" >>"$CALL_LOG"\nexit 0');
    executable(join(bin, 'helm'), 'printf "path-helm|%s\\n" "$*" >>"$CALL_LOG"\nexit 0');
    const explicit = join(root, 'selected-helm');
    executable(
      explicit,
      [
        'printf "explicit-helm|%s\\n" "$*" >>"$CALL_LOG"',
        'if [ "$1" = "template" ]; then',
        '  printf "%s\\n" "apiVersion: v1" "kind: ConfigMap" "metadata:" "  name: fixture"',
        'fi',
        'exit 0',
      ].join('\n'),
    );
    executable(
      join(bin, 'kubectl'),
      [
        'printf "kubectl|%s\\n" "$*" >>"$CALL_LOG"',
        'if [ "$1" = "--context" ] && [ "$3" = "version" ]; then exit 0; fi',
        'if [ "$1" = "--context" ] && [ "$3" = "create" ]; then exit 0; fi',
        'if [ "$1" = "--context" ] && [ "$3" = "apply" ]; then exit 0; fi',
        'exit 0',
      ].join('\n'),
    );
    const result = spawnSync('/bin/bash', [qualify, 'foundation'], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        CALL_LOG: log,
        HELM_BIN: explicit,
        OPENSLACK_K8S_QUALIFY_CONTEXT: 'kind-qualification-test',
      },
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls.some((line) => line.startsWith('node|'))).toBe(true);
    const helmCalls = calls.filter((line) => line.startsWith('explicit-helm|'));
    expect(helmCalls).toHaveLength(6);
    expect(calls.some((line) => line.startsWith('path-helm|'))).toBe(false);
    for (const call of helmCalls) {
      const chart = call.split(' ').find((part) => part.includes('/deploy/kubernetes/charts/'));
      expect(chart?.startsWith(`${repoRoot}/`)).toBe(true);
    }
  });

  it('translates absolute chart paths back into the Docker fallback mount namespace', () => {
    const root = tempRoot();
    const bin = join(root, 'bin');
    const cwd = join(root, 'outside');
    const log = join(root, 'calls.log');
    mkdirSync(bin);
    mkdirSync(cwd);
    executable(join(bin, 'node'), 'exit 0');
    executable(join(bin, 'helm'), 'printf "path-helm|%s\\n" "$*" >>"$CALL_LOG"\nexit 99');
    executable(
      join(bin, 'docker'),
      [
        'printf "docker|%s\\n" "$*" >>"$CALL_LOG"',
        'case " $* " in',
        '  *" template "*) printf "%s\\n" "apiVersion: v1" "kind: ConfigMap" "metadata:" "  name: fixture" ;;',
        'esac',
        'exit 0',
      ].join('\n'),
    );
    executable(join(bin, 'kubectl'), 'exit 0');
    const result = spawnSync('/bin/bash', [qualify, 'foundation'], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        // Keep the fallback branch hermetic even when the CI host has Helm in
        // /usr/local/bin or a hosted tool cache.
        PATH: `${bin}:/usr/bin:/bin`,
        CALL_LOG: log,
        HELM_BIN: '',
        OPENSLACK_K8S_QUALIFY_CONTEXT: 'kind-qualification-test',
      },
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    const dockerCalls = calls.filter((line) => line.startsWith('docker|'));
    expect(dockerCalls).toHaveLength(6);
    expect(calls.some((line) => line.startsWith('path-helm|'))).toBe(false);
    for (const call of dockerCalls) {
      expect(call).toContain('/repo/deploy/kubernetes/charts/');
      expect(call).not.toContain(`${repoRoot}/deploy/kubernetes/charts/`);
    }
  });

  it('consumes a large kubectl response before grepping without SIGPIPE', () => {
    const root = tempRoot();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    executable(
      join(bin, 'kubectl'),
      [
        'if [ "${FAKE_KUBECTL_FAIL:-}" = 1 ]; then exit 42; fi',
        'printf "target-line\\n"',
        'awk \'BEGIN { line="padding-padding-padding-padding-padding-padding-padding"; for (i=0; i<120000; i++) print line }\'',
        'exit 0',
      ].join('\n'),
    );
    const script = [
      'set -euo pipefail',
      `source "${library}"`,
      'kubectl_output_matches "^target-line$" "$WORK" get --raw /metrics',
      'echo matched',
    ].join('\n');
    const matched = spawnSync('/bin/bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, WORK: root },
      timeout: 20_000,
    });
    expect(matched.status, matched.stderr).toBe(0);
    expect(matched.stdout.trim()).toBe('matched');
    const noMatch = spawnSync(
      '/bin/bash',
      [
        '-c',
        `source "${library}"; if kubectl_output_matches '^absent$' "$WORK" get --raw /metrics; then exit 0; else exit 3; fi`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, WORK: root },
        timeout: 20_000,
      },
    );
    expect(noMatch.status).toBe(3);
    const failed = spawnSync(
      '/bin/bash',
      [
        '-c',
        `source "${library}"; kubectl_output_matches '^target-line$' "$WORK" get --raw /metrics`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          WORK: root,
          FAKE_KUBECTL_FAIL: '1',
        },
        timeout: 20_000,
      },
    );
    expect(failed.status).toBe(42);
    expect(
      spawnSync('/bin/sh', ['-c', `ls "${root}"/kubectl-capture.* 2>/dev/null`]).stdout.toString(),
    ).toBe('');
  });

  it('hashes files with sha256sum, shasum, or openssl and fails explicitly', () => {
    const root = tempRoot();
    const file = join(root, 'payload');
    writeFileSync(file, 'payload');
    const digest = 'a'.repeat(64);
    for (const [tool, body] of [
      ['sha256sum', 'printf "%s  %s\\n" "$FAKE_HASH" "$FAKE_FILE"'],
      ['shasum', 'printf "%s  %s\\n" "$FAKE_HASH" "$FAKE_FILE"'],
      ['openssl', 'printf "SHA2-256(%s)= %s\\n" "$FAKE_FILE" "$FAKE_HASH"'],
    ] as const) {
      const bin = join(root, `only-${tool}`);
      mkdirSync(bin);
      executable(join(bin, tool), body);
      const result = spawnSync('/bin/bash', ['-c', `source "${library}"; sha256_file "$FILE"`], {
        encoding: 'utf8',
        env: { ...process.env, PATH: bin, FILE: file, FAKE_FILE: file, FAKE_HASH: digest },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(digest);
    }
    const failing = join(root, 'failing-tool');
    mkdirSync(failing);
    executable(join(failing, 'sha256sum'), 'exit 9');
    executable(join(failing, 'shasum'), 'printf "%s  %s\\n" "$FAKE_HASH" "$FAKE_FILE"');
    const failed = spawnSync('/bin/bash', ['-c', `source "${library}"; sha256_file "$FILE"`], {
      encoding: 'utf8',
      env: { ...process.env, PATH: failing, FILE: file, FAKE_FILE: file, FAKE_HASH: digest },
    });
    expect(failed.status).toBe(9);
    const missing = join(root, 'missing-tools');
    mkdirSync(missing);
    const unavailable = spawnSync('/bin/bash', ['-c', `source "${library}"; sha256_file "$FILE"`], {
      encoding: 'utf8',
      env: { ...process.env, PATH: missing, FILE: file },
    });
    expect(unavailable.status).toBe(127);
    expect(unavailable.stderr).toContain('sha256sum, shasum, or openssl is required');
    const invalid = join(root, 'invalid-tool');
    mkdirSync(invalid);
    executable(join(invalid, 'sha256sum'), 'printf "not-a-digest  %s\\n" "$FAKE_FILE"');
    const malformed = spawnSync('/bin/bash', ['-c', `source "${library}"; sha256_file "$FILE"`], {
      encoding: 'utf8',
      env: { ...process.env, PATH: invalid, FILE: file, FAKE_FILE: file },
    });
    expect(malformed.status).toBe(1);
    expect(malformed.stderr).toContain('invalid digest');
  });

  it('stops before writing files when mktemp fails', () => {
    const root = tempRoot();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    executable(join(bin, 'mktemp'), 'exit 73');
    executable(join(bin, 'node'), 'exit 0');
    executable(join(bin, 'kubectl'), 'exit 0');
    const result = spawnSync('/bin/bash', [qualify, 'foundation'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:/usr/bin:/bin`,
        TMPDIR: root,
        HELM_BIN: '',
        OPENSLACK_K8S_QUALIFY_CONTEXT: 'kind-qualification-test',
      },
      timeout: 30_000,
    });
    expect(result.status).toBe(73);
    expect(existsSync(join(root, 'governance-control.yaml'))).toBe(false);
    const runnerBuild = spawnSync(
      '/bin/bash',
      [join(repoRoot, 'scripts/kubernetes/build-runner-image.sh')],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: root },
        timeout: 30_000,
      },
    );
    expect(runnerBuild.status).toBe(73);
  });
});
