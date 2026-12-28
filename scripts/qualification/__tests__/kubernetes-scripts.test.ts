import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PINNED_HELM_IMAGE, selectHelmInvocation } from '../../kubernetes/helm-command.mjs';
import {
  dnsOnlyEgressErrors,
  findUniqueDeploymentBySuffix,
  scalarStringErrors,
} from '../../kubernetes/verify-rules.mjs';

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

  it('prefers a unique Deployment suffix regardless of template order', () => {
    const docs = [
      { kind: 'Deployment', metadata: { name: 'release-shadow' } },
      { kind: 'Deployment', metadata: { name: 'release-authority' } },
      { kind: 'Deployment', metadata: { name: 'release-budget' } },
    ];
    expect(findUniqueDeploymentBySuffix(docs, '-authority').deployment?.metadata.name).toBe(
      'release-authority',
    );
    expect(
      findUniqueDeploymentBySuffix(docs.reverse(), '-authority').deployment?.metadata.name,
    ).toBe('release-authority');
    expect(findUniqueDeploymentBySuffix(docs.slice(0, 1), '-authority').error).toMatch(
      /exactly one Deployment ending -authority, found 0/u,
    );
  });

  it('reports missing egress ports as allow-all violations without throwing', () => {
    const missing = { spec: { egress: [{ to: [{ namespaceSelector: {} }] }] } };
    expect(() => dnsOnlyEgressErrors(missing)).not.toThrow();
    expect(dnsOnlyEgressErrors(missing)).toEqual([
      'DNS egress rule must name explicit ports (missing ports allows all ports)',
    ]);
    expect(
      dnsOnlyEgressErrors({
        spec: {
          egress: [{ to: [{ namespaceSelector: {} }], ports: [{ port: 53, protocol: 'UDP' }] }],
        },
      }),
    ).toEqual([]);
  });

  it('rejects non-string Kubernetes names and label values in parsed manifests', () => {
    expect(
      scalarStringErrors([
        { metadata: { name: true, labels: { 'app.kubernetes.io/name': '123' } } },
      ]),
    ).toEqual(expect.arrayContaining(['manifest[0].metadata.name must be a string']));
    expect(scalarStringErrors([{ kind: 'StatefulSet', spec: { serviceName: 123 } }])).toContain(
      'manifest[0].spec.serviceName must be a string',
    );
    expect(scalarStringErrors([{ metadata: { name: 'valid' } }])).toEqual([]);
  });

  it('only exempts explicitly disposable context names without opt-in', () => {
    const root = tempRoot();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const log = join(root, 'calls.log');
    executable(join(bin, 'node'), 'printf "node|%s\\n" "$*" >>"$CALL_LOG"\nexit 0');
    executable(join(bin, 'kubectl'), 'printf "kubectl|%s\\n" "$*" >>"$CALL_LOG"\nexit 0');
    const run = (context: string, allow = false) =>
      spawnSync('/bin/bash', [qualify, 'workflow-control'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:/usr/bin:/bin`,
          TMPDIR: root,
          CALL_LOG: log,
          HELM_BIN: '',
          OPENSLACK_K8S_QUALIFY_CONTEXT: context,
          OPENSLACK_K8S_ALLOW_NON_DISPOSABLE_CONTEXT: allow ? '1' : '',
        },
      });
    for (const denied of [
      'shared-dev',
      'company-ci',
      'integration-test',
      'kindergarten',
      'company-kind-prod',
    ]) {
      const result = run(denied);
      expect(result.status, denied).toBe(1);
      expect(result.stderr).toContain('not explicitly disposable');
    }
    expect(existsSync(log)).toBe(false);
    for (const accepted of [
      'kind-openslack-qualification',
      'k3d.local',
      'qualification-run',
      'qualification',
    ]) {
      const result = run(accepted);
      expect(result.status, accepted).toBe(1);
      expect(result.stderr).not.toContain('not explicitly disposable');
      expect(result.stderr).toContain('local helm executable');
    }
    expect(readFileSync(log, 'utf8')).toContain('node|');
    for (const explicitlyAllowed of ['shared-dev', 'company-ci']) {
      const result = run(explicitlyAllowed, true);
      expect(result.stderr).not.toContain('not explicitly disposable');
      expect(result.stderr).toContain('local helm executable');
    }
  });

  it('probes through an owned loopback port-forward and rejects wrong response bodies', () => {
    const root = tempRoot();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const log = join(root, 'kubectl.log');
    const fake = join(root, 'fake-kubectl.cjs');
    writeFileSync(
      fake,
      [
        "const http = require('node:http');",
        "const fs = require('node:fs');",
        `fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');`,
        "if (process.argv.includes('exec')) {",
        "  process.stdout.write('HTTP/1.1 200 OK\\r\\nContent-Length: 6\\r\\n\\r\\nready\\n');",
        '  process.exit(0);',
        '}',
        'const server = http.createServer((req, res) => {',
        "  res.statusCode = process.env.PROBE_STATUS === '503' ? 503 : 200;",
        "  res.end(process.env.PROBE_STATUS === '503' ? 'unavailable' : 'ready\\n');",
        '});',
        "server.listen(0, '127.0.0.1', () => process.stdout.write(`Forwarding from 127.0.0.1:${server.address().port} -> 8080\\n`));",
        "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
      ].join('\n'),
    );
    executable(join(bin, 'kubectl'), `exec "${process.execPath}" "${fake}" "$@"`);
    const probe = join(repoRoot, 'scripts/kubernetes/probe-service.mjs');
    const args = [
      probe,
      'kind-test',
      'openslack-test',
      'example',
      '8080',
      '/health/ready',
      '^ready',
    ];
    const ok = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
      timeout: 20_000,
    });
    expect(ok.status, ok.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain('--context kind-test --namespace openslack-test port-forward');
    expect(calls).toContain('svc/example :8080');
    expect(calls).not.toContain('get --raw');
    expect(calls).not.toContain('/proxy/');
    const rejected = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, PROBE_STATUS: '503' },
      timeout: 20_000,
    });
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('HTTP 503');
    const execProbe = spawnSync(process.execPath, [...args, 'deployment/example'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
      timeout: 20_000,
    });
    expect(execProbe.status, execProbe.stderr).toBe(0);
    expect(readFileSync(log, 'utf8')).toContain(
      '--context kind-test --namespace openslack-test exec deployment/example -- /bin/bash -ec',
    );
  });

  it('runs the TypeScript project build before staging the runner image bundle', () => {
    const root = tempRoot();
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(join(repo, 'scripts/kubernetes'), { recursive: true });
    cpSync(
      join(repoRoot, 'scripts/kubernetes/build-runner-image.sh'),
      join(repo, 'scripts/kubernetes/build-runner-image.sh'),
    );
    cpSync(library, join(repo, 'scripts/kubernetes/lib.sh'));
    mkdirSync(join(repo, 'packages/workflows'), { recursive: true });
    writeFileSync(join(repo, 'packages/workflows/tsconfig.json'), '{}');
    mkdirSync(join(repo, 'node_modules/.bin'), { recursive: true });
    mkdirSync(join(repo, 'services/workflow-control'), { recursive: true });
    for (const entry of ['go.mod', 'go.sum']) {
      writeFileSync(join(repo, 'services/workflow-control', entry), 'fixture\n');
    }
    for (const dir of [
      'cmd',
      'internal',
      'authoritycontract',
      'budgetcontract',
      'runnerbindingcontract',
      'runnerprotocol',
    ]) {
      mkdirSync(join(repo, 'services/workflow-control', dir));
    }
    writeFileSync(join(repo, 'services/workflow-control/main.go'), 'package main\n');
    const calls = join(root, 'calls.log');
    const marker = join(root, 'built-dist.txt');
    const tsc = join(repo, 'node_modules/.bin/tsc');
    writeFileSync(
      tsc,
      `#!/bin/sh\nprintf 'tsc|%s\\n' "$*" >>"$CALL_LOG"\nprintf 'fresh' >"$BUILD_MARKER"\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(tsc, 0o755);
    executable(
      join(bin, 'bun'),
      [
        'printf "bun|%s\\n" "$*" >>"$CALL_LOG"',
        'test -f "$BUILD_MARKER" || exit 91',
        'root=""',
        'while [ "$#" -gt 0 ]; do if [ "$1" = "--bundle-root" ]; then shift; root="$1"; fi; shift; done',
        'mkdir -p "$root"',
        'printf "{}\\n" >"$root/workflow-runner-bundle.v1.json"',
      ].join('\n'),
    );
    executable(
      join(bin, 'docker'),
      [
        'printf "docker|%s\\n" "$*" >>"$CALL_LOG"',
        'if [ "$1" = "cp" ]; then for last in "$@"; do :; done; : >"$last"; fi',
        'if [ "$1" = "create" ]; then printf "fake-container\\n"; fi',
        'exit 0',
      ].join('\n'),
    );
    const env = {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      TMPDIR: root,
      CALL_LOG: calls,
      BUILD_MARKER: marker,
    };
    const built = spawnSync(
      '/bin/bash',
      [join(repo, 'scripts/kubernetes/build-runner-image.sh'), 'fixture:tag'],
      {
        cwd: root,
        encoding: 'utf8',
        env,
        timeout: 30_000,
      },
    );
    expect(built.status, built.stderr).toBe(0);
    const sequence = readFileSync(calls, 'utf8').trim().split('\n');
    expect(sequence[0]).toMatch(/^tsc\|--build --force .*packages\/workflows\/tsconfig.json$/u);
    expect(
      sequence.findIndex((line) => line.startsWith('bun|') && line.includes(' stage')),
    ).toBeGreaterThan(0);
    expect(sequence.at(-1)).toMatch(/^docker\|build/u);
    writeFileSync(tsc, '#!/bin/sh\nexit 81\n', { mode: 0o755 });
    const failedCalls = join(root, 'failed-calls.log');
    const failed = spawnSync(
      '/bin/bash',
      [join(repo, 'scripts/kubernetes/build-runner-image.sh')],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...env, CALL_LOG: failedCalls },
        timeout: 30_000,
      },
    );
    expect(failed.status).toBe(81);
    expect(existsSync(failedCalls)).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith('openslack-runner-image.'))).toEqual(
      [],
    );
  });

  it('marks MCP image revisions dirty for untracked source but not ignored files', () => {
    const root = tempRoot();
    const repo = join(root, 'repo');
    const bin = join(root, 'bin');
    mkdirSync(repo);
    mkdirSync(bin);
    mkdirSync(join(repo, 'scripts/kubernetes'), { recursive: true });
    cpSync(
      join(repoRoot, 'scripts/kubernetes/build-mcp-http-image.sh'),
      join(repo, 'scripts/kubernetes/build-mcp-http-image.sh'),
    );
    writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
    writeFileSync(join(repo, 'tracked.txt'), 'committed\n');
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    git('init', '-q');
    git('add', 'tracked.txt', '.gitignore', 'scripts');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-qm',
      'fixture',
    );
    const head = git('rev-parse', 'HEAD');
    executable(join(bin, 'docker'), 'printf "docker|%s\\n" "$*" >>"$CALL_LOG"\nexit 0');
    const run = () =>
      spawnSync(
        '/bin/bash',
        [join(repo, 'scripts/kubernetes/build-mcp-http-image.sh'), 'fixture:mcp'],
        {
          encoding: 'utf8',
          env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, CALL_LOG: join(root, 'docker.log') },
          timeout: 20_000,
        },
      );
    mkdirSync(join(repo, 'ignored'));
    writeFileSync(join(repo, 'ignored/cache'), 'ignored');
    expect(run().stdout).toContain(`source_revision=${head}\n`);
    writeFileSync(join(repo, 'new-source.ts'), 'export {};\n');
    const dirty = run();
    expect(dirty.status, dirty.stderr).toBe(0);
    expect(dirty.stdout).toContain(`source_revision=${head}-dirty\n`);
  });

  it('stops before writing files when mktemp fails', () => {
    const root = tempRoot();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    executable(join(bin, 'mktemp'), 'exit 73');
    executable(join(bin, 'node'), 'exit 0');
    executable(join(bin, 'kubectl'), 'exit 0');
    const beforeEntries = readdirSync(root).sort();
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
    expect(readdirSync(root).sort()).toEqual(beforeEntries);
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
    expect(readdirSync(root).sort()).toEqual(beforeEntries);
  });
});
