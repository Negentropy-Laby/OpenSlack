import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';
import {
  testExecutable,
  testProcessEnvironment,
  testTemporaryDirectory,
  testBash,
} from '../../testing/process-fixture.mjs';
import {
  createChildEnvironment,
  parseBunfigOutput,
  validateBunfig,
  validateLockfile,
} from '../../ci/install-dependencies.mjs';
import { HARNESS_COMPATIBILITY_SHA } from '../../../integrations/deepseek-harness/compatibility-witness.mjs';

const workflow = readFileSync(
  resolve(import.meta.dirname, '..', '..', '..', '.github', 'workflows', 'openslack-release.yml'),
  'utf-8',
);
const build = readFileSync(resolve(import.meta.dirname, '..', 'build.ts'), 'utf-8');

function npmLockfile(source: string): string {
  return JSON.stringify({
    lockfileVersion: 1,
    configVersion: 1,
    workspaces: { '': { name: 'official-source-test' } },
    packages: {
      example: ['example@1.0.0', source, {}, `sha512-${Buffer.alloc(64).toString('base64')}`],
    },
  });
}

describe('native release workflow integrity', () => {
  it('checks dependency sources before every supported root installation without masking failures', () => {
    const root = resolve(import.meta.dirname, '../../..');
    const expected = new Map<string, string[]>([
      ['notification-delivery-service.yml', ['validate', 'workflow-runner-windows']],
      ['notification-import-qualification.yml', ['qualification']],
      ['npm-stage-publish.yml', ['publish']],
      ['openslack-issue-done.yml', ['on-pr-merged']],
      ['openslack-release.yml', ['build', 'node22-core']],
      [
        'openslack-reusable-validate.yml',
        ['public-pack', 'validate', 'node22-core', 'macos-read-paths'],
      ],
      ['openslack-self-canary.yml', ['canary']],
      ['openslack-self-observe.yml', ['observe']],
      ['openslack-self-validate.yml', ['classify']],
      ['openslack-tui-gate.yml', ['tui-visual-gate']],
    ]);
    const observed: string[] = [];
    for (const name of readdirSync(join(root, '.github/workflows')).filter((name) =>
      /\.ya?ml$/.test(name),
    )) {
      const config = parse(readFileSync(join(root, '.github/workflows', name), 'utf8'));
      for (const [jobName, job] of Object.entries(config.jobs ?? {}) as Array<
        [
          string,
          {
            defaults?: { run?: { 'working-directory'?: string } };
            steps?: Array<{
              name?: string;
              uses?: string;
              run?: string;
              if?: string;
              'continue-on-error'?: unknown;
              'working-directory'?: string;
            }>;
          },
        ]
      >) {
        const steps = job.steps ?? [];
        for (const [installIndex, install] of steps.entries()) {
          expect(
            install.run ?? '',
            `${name}/${jobName}: unsupported bare root installation`,
          ).not.toMatch(/\bbun\s+install\b/);
          if (install.run !== 'node scripts/ci/install-dependencies.mjs') continue;
          const context = `${name}/${jobName}`;
          observed.push(context);
          const nodeIndex = steps.findIndex((step) => step.uses?.startsWith('actions/setup-node@'));
          const checkoutIndex = steps.findIndex((step) =>
            step.uses?.startsWith('actions/checkout@'),
          );
          const bunIndex = steps.findIndex((step) => step.uses?.startsWith('oven-sh/setup-bun@'));
          const checks = steps.filter(
            (step) => step.name === 'Check dependency sources before installation',
          );
          expect(checks, context).toHaveLength(1);
          const check = checks[0];
          const checkIndex = steps.indexOf(check);
          expect(check.run, context).toBe('node scripts/ci/install-dependencies.mjs --check');
          expect(checkoutIndex, context).toBeGreaterThanOrEqual(0);
          expect(nodeIndex, context).toBeGreaterThan(checkoutIndex);
          expect(checkIndex, context).toBe(nodeIndex + 1);
          expect(installIndex, context).toBeGreaterThan(checkIndex);
          expect(bunIndex, context).toBeGreaterThan(checkIndex);
          expect(installIndex, context).toBeGreaterThan(bunIndex);
          for (const step of [check, install]) {
            expect(step.if, context).toBeUndefined();
            expect(step['continue-on-error'], context).toBeUndefined();
            expect(
              step['working-directory'] ?? job.defaults?.run?.['working-directory'] ?? '.',
              context,
            ).toBe('.');
            expect(step.run, context).not.toMatch(
              /(?:always\s*\(|\|\||\b(?:true|continue-on-error)\b|\$LASTEXITCODE)/i,
            );
          }
        }
      }
    }
    expect(observed.sort()).toEqual(
      [...expected].flatMap(([name, jobs]) => jobs.map((job) => `${name}/${job}`)).sort(),
    );
    const release = parse(workflow);
    expect(
      release.jobs.publish.steps.some((step: { run?: string }) =>
        step.run?.includes('install-dependencies.mjs'),
      ),
    ).toBe(false);
    const isolation = release.jobs.build.steps.find(
      (step: { name?: string }) =>
        step.name === 'Verify official dependency installation isolation',
    );
    expect(
      isolation,
      'both native release platforms must execute the new installer regressions',
    ).toBeDefined();
    expect(isolation.if).toBeUndefined();
    expect(isolation['continue-on-error']).toBeUndefined();
    expect(isolation.run).toBe(
      'node node_modules/vitest/vitest.mjs run scripts/release/__tests__/dependency-install.test.ts',
    );
    const pluginIndex = release.jobs.build.steps.findIndex(
      (step: { name?: string }) => step.name === 'Build the OpenSlack-owned external plugin',
    );
    expect(
      pluginIndex,
      'the required Harness project must have a fresh witness before Vitest loads any project',
    ).toBeGreaterThanOrEqual(0);
    expect(release.jobs.build.steps.indexOf(isolation)).toBeGreaterThan(pluginIndex);
  });

  it('fails required PR validation for package build, digest comparison or formatting failures', () => {
    const { jobs } = parse(
      readFileSync(
        resolve(import.meta.dirname, '../../../.github/workflows/openslack-reusable-validate.yml'),
        'utf8',
      ),
    );
    const pack = jobs['public-pack'];
    expect(jobs.platforms.steps[0].run).toContain('runners=["ubuntu-24.04","windows-2022"]');
    expect(pack.strategy.matrix.runner).toBe('${{ fromJSON(needs.platforms.outputs.runners) }}');
    expect(pack['timeout-minutes']).toBe(15);
    expect(pack.permissions).toEqual({ contents: 'read' });
    expect(pack.steps).toContainEqual({ run: 'bun run public:verify' });
    const publish = parse(
      readFileSync(
        resolve(import.meta.dirname, '../../../.github/workflows/npm-stage-publish.yml'),
        'utf8',
      ),
    ).jobs.publish;
    for (const tool of ['node', 'bun']) {
      const key = tool + '-version';
      const pin = (job: typeof pack) =>
        job.steps.find((step: { with?: Record<string, unknown> }) => step.with?.[key])?.with[key];
      expect(pin(pack)).toBeTruthy();
      expect(pin(pack)).toBe(pin(publish));
    }
    for (const job of [pack, publish])
      expect(job.steps).toContainEqual(expect.objectContaining({ run: 'npm run p6:npm:install' }));
    expect(jobs.validate['timeout-minutes']).toBe(60);
    expect(jobs.validate.steps).toContainEqual(
      expect.objectContaining({ run: 'bun run format:check' }),
    );
    const required = jobs.result;
    expect(required.name).toBe('validate');
    expect(required.needs).toEqual(['platforms', 'public-pack', 'validate']);
    expect(required.if).toBe('${{ always() }}');
    for (const upstream of required.needs)
      expect(required.steps[0].if).toContain('needs.' + upstream + ".result != 'success'");
    expect(required.steps[0].run).toBe('exit 1');
    expect(required.steps.at(-1).run).toContain('node scripts/ci/compare-public-manifests.mjs');
  });

  it('prepares pinned Go before plugin build and verifies its private module without service scaffolding', () => {
    const root = resolve(import.meta.dirname, '../../..');
    for (const [name, job] of [
      ['openslack-release.yml', 'build'],
      ['openslack-reusable-validate.yml', 'validate'],
    ] as const) {
      const steps = parse(readFileSync(join(root, '.github/workflows', name), 'utf8')).jobs[job]
        .steps;
      const plugin = steps.findIndex(
        (step: { name?: string }) => step.name === 'Build the OpenSlack-owned external plugin',
      );
      const go = steps.findIndex(
        (step: { uses?: string; with?: Record<string, unknown> }) =>
          step.uses?.startsWith('actions/setup-go@') && step.with?.['go-version'] === '1.26.5',
      );
      expect(go, name).toBeGreaterThanOrEqual(0);
      expect(go, name).toBeLessThan(plugin);
      const verification = steps.find(
        (step: { name?: string }) => step.name === 'Verify the private supervisor module',
      );
      expect(verification.workingDirectory ?? verification['working-directory']).toBe(
        'integrations/deepseek-harness/native-supervisor',
      );
      expect(verification.env).toEqual({ GOWORK: 'off', GOTOOLCHAIN: 'local' });
      expect(verification.run).toContain('go test ./...');
      expect(verification.run).toContain('go vet ./...');
      expect(verification.run).not.toContain('services/');
    }
  });
  it('keeps both required Harness compatibility preparations and dependency pins identical', () => {
    const reusable = parse(
      readFileSync(
        resolve(import.meta.dirname, '../../../.github/workflows/openslack-reusable-validate.yml'),
        'utf8',
      ),
    );
    const release = parse(workflow);
    const jobs = [reusable.jobs.validate, release.jobs.build];
    const preparation = jobs.map((job) =>
      job.steps.find(
        (step: { name?: string }) =>
          step.name === 'Prepare original Harness artifacts and public declarations',
      ),
    );
    expect(preparation[0]).toBeDefined();
    expect(preparation[1]).toEqual(preparation[0]);
    const helperPath = resolve(import.meta.dirname, '../../ci/prepare-harness-deps.sh');
    const helper = readFileSync(helperPath, 'utf8');
    const bash = testBash();
    const syntax = bash.spawn(['-n', bash.path(helperPath)]);
    expect(syntax.status, syntax.stderr).toBe(0);
    expect(preparation[0].run).toBe('bash scripts/ci/prepare-harness-deps.sh');
    expect(preparation[0]['working-directory']).toBeUndefined();
    expect(helper).toContain('HARNESS_COMPATIBILITY_SHA');
    expect(helper).toContain('capture_harness_inputs');
    expect(helper).toContain("git('ls-files', '--stage')");
    expect(helper).toContain("git('for-each-ref'");
    expect(helper).toContain('--side-effects-cache=false');
    expect(helper).toContain('--verify-store-integrity=true');
    expect(helper).toContain('--store-dir "$openslack_ci_store"');
    expect(helper).not.toMatch(/(?:git\s+(?:reset|clean)|--no-frozen|--ignore-integrity)/);
    for (const job of jobs) {
      expect(job.env.OPENSLACK_HARNESS_COMPATIBILITY).toBe('required');
      const steps = job.steps;
      const checkout = steps.find(
        (step: { with?: Record<string, string> }) =>
          step.with?.repository === 'deepseek-ai/deepseek-harness',
      );
      expect(checkout.with).toMatchObject({
        ref: HARNESS_COMPATIBILITY_SHA,
        'persist-credentials': false,
      });
      expect(checkout.id).toBe('harness-source');
      expect(
        steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/setup-node@')).with[
          'node-version'
        ],
      ).toBe('24.18.1');
      expect(helper).toContain('pnpm@11.28.5');
      const prepareIndex = steps.indexOf(preparation[jobs.indexOf(job)]);
      const pluginIndex = steps.findIndex(
        (step: { name?: string }) => step.name === 'Build the OpenSlack-owned external plugin',
      );
      expect(prepareIndex).toBeGreaterThan(steps.indexOf(checkout));
      expect(pluginIndex).toBeGreaterThan(prepareIndex);
      expect(
        steps
          .slice(0, prepareIndex)
          .some((step: { run?: string }) => /vitest\s+run/.test(step.run ?? '')),
      ).toBe(false);
      expect(helper).toContain('pnpm install --frozen-lockfile');
      expect(helper).toContain('pnpm run build:artifacts');
      expect(helper).toContain('pnpm run build:check');
      const cache = steps.find(
        (step: { name?: string }) => step.name === 'Cache original Harness downloads',
      );
      expect(cache.uses).toBe('actions/cache@cdf6c1fa76f9f475f3d7449005a359c84ca0f306');
      expect(cache.with.path).toBe('.openslack.local/ci/pnpm-store');
      expect(cache.with['restore-keys']).toBeUndefined();
      expect(cache.with.key).toContain('${{ runner.os }}');
      expect(cache.with.key).toContain('${{ steps.harness-source.outputs.commit }}');
      expect(cache.with.key).toContain(
        "${{ hashFiles('.openslack.local/ci/harness-original/pnpm-lock.yaml') }}",
      );
      expect(cache.with.key).toContain('node24.18.1-pnpm11.28.5');
      expect(cache.with.key.endsWith('-end')).toBe(true);
      expect(steps.indexOf(cache)).toBeGreaterThan(steps.indexOf(checkout));
      expect(steps.indexOf(cache)).toBeLessThan(prepareIndex);
      expect(preparation[0].if).toBeUndefined();
    }
  });

  it('canonicalizes the existing Windows temporary directory before native validation', () => {
    const steps = parse(workflow).jobs.build.steps;
    const index = steps.findIndex(
      (step: { name?: string }) => step.name === 'Canonicalize Windows validation temporary paths',
    );
    expect(index).toBeGreaterThan(
      steps.findIndex((step: { uses?: string }) => step.uses?.startsWith('actions/setup-node@')),
    );
    expect(index).toBeLessThan(
      steps.findIndex(
        (step: { name?: string }) =>
          step.name === 'Prepare original Harness artifacts and public declarations',
      ),
    );
    const step = steps[index];
    expect(step.if).toBe("${{ matrix.target == 'windows-x64' }}");
    expect(step.shell).toBe('bash');
    const program = /^node --input-type=module <<'NODE'\n([\s\S]+)\nNODE\n?$/.exec(step.run)?.[1];
    expect(program).toBeTypeOf('string');
    const root = testTemporaryDirectory('openslack-ci-temp-');
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const target = join(root, 'physical temporary directory with spaces');
    const alias = join(root, 'temporary alias');
    mkdirSync(target);
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const output = join(root, 'github-env');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', program!], {
      env: {
        ...testProcessEnvironment(),
        TEMP: alias,
        TMP: alias,
        TMPDIR: alias,
        GITHUB_ENV: output,
      },
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const canonical = realpathSync.native(target);
    expect(readFileSync(output, 'utf8')).toBe(`TEMP=${canonical}\nTMP=${canonical}\n`);
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(readdirSync(target)).toEqual([]);
  });

  it('pins every Bun setup and its local types to the reviewed toolchain', () => {
    const root = resolve(import.meta.dirname, '../../..');
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    expect(manifest.devDependencies['bun-types']).toBe('1.4.0');
    const directory = resolve(root, '.github/workflows');
    let setups = 0;
    for (const name of readdirSync(directory).filter((name) => /\.ya?ml$/.test(name))) {
      const config = parse(readFileSync(resolve(directory, name), 'utf8'));
      for (const job of Object.values(config.jobs ?? {}) as Array<{
        steps?: Array<{ uses?: string; with?: Record<string, unknown> }>;
      }>) {
        for (const step of job.steps ?? []) {
          if (!step.uses?.startsWith('oven-sh/setup-bun@')) continue;
          setups++;
          expect(step.with?.['bun-version'], name).toBe('1.4.0');
          expect(step.with?.['bun-version-file'], name).toBeUndefined();
        }
      }
    }
    expect(setups).toBeGreaterThan(0);
  });

  it('pins the default Bun registry to the public official source', () => {
    const root = resolve(import.meta.dirname, '../../..');
    const isolated = testTemporaryDirectory('openslack-bunfig-source-');
    onTestFinished(() => rmSync(isolated, { recursive: true, force: true }));
    const bootstrap = join(isolated, 'bootstrap.toml');
    writeFileSync(
      bootstrap,
      '[install]\nauto = "disable"\nregistry = "https://registry.npmjs.org"\n',
      { mode: 0o600 },
    );
    writeFileSync(join(isolated, '.npmrc'), '', { mode: 0o600 });
    writeFileSync(join(isolated, '.bunfig.toml'), '', { mode: 0o600 });
    const env = createChildEnvironment(testProcessEnvironment(), isolated);
    const result = spawnSync(
      testExecutable('bun', env),
      [
        '--no-env-file',
        `--config=${bootstrap}`,
        '-e',
        'console.log(JSON.stringify({bunVersion:Bun.version,config:Bun.TOML.parse(await Bun.stdin.text())}))',
      ],
      {
        cwd: isolated,
        env,
        input: readFileSync(join(root, 'bunfig.toml'), 'utf8'),
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, 'isolated Bun TOML parser must exit successfully').toBe(0);
    expect(() => validateBunfig(parseBunfigOutput(result.stdout))).not.toThrow();
  });

  it('classifies every lockfile package and keeps explicit npm tarballs on the official source', () => {
    const path = resolve(import.meta.dirname, '../../../bun.lock');
    const classified = validateLockfile(readFileSync(path));
    expect(classified.npm + classified.workspaces).toBe(classified.packages);
    expect(classified.explicit + classified.default).toBe(classified.npm);
  });

  it('accepts an official npm tarball independently of the current dependency inventory', () => {
    expect(() =>
      validateLockfile(npmLockfile('https://registry.npmjs.org/example/-/example-1.0.0.tgz')),
    ).not.toThrow();
  });

  it.each([
    'https://registry.npmmirror.com/example/-/example-1.0.0.tgz',
    'http://registry.npmjs.org/example/-/example-1.0.0.tgz',
    'https://registry.npmjs.org.invalid/example/-/example-1.0.0.tgz',
    'https://fixture@registry.npmjs.org/example/-/example-1.0.0.tgz',
  ])('rejects a non-official npm source: %s', (source) => {
    expect(() => validateLockfile(npmLockfile(source))).toThrow();
  });

  it('runs PR release smoke and cleanup qualification for both native targets', () => {
    for (const path of [
      "'apps/**'",
      "'packages/**'",
      "'services/cleanup-broker/**'",
      "'templates/**'",
      "'scripts/release/**'",
      "'scripts/cleanup-broker/**'",
      "'.openslack/modules.yaml'",
      "'docs/user/guides/install-openslack.md'",
      "'docs/user/guides/manual-upgrade-rollback.md'",
      "'package.json'",
      "'bun.lock'",
      "'tsconfig.json'",
    ]) {
      expect(workflow).toContain(`- ${path}`);
    }
    const config = parse(workflow);
    expect(config.permissions).toEqual({ contents: 'read' });
    expect(config.jobs.build.strategy.matrix.include).toEqual([
      { target: 'windows-x64', runner: 'windows-2022' },
      { target: 'linux-x64', runner: 'ubuntu-24.04' },
    ]);
    const steps = config.jobs.build.steps;
    const index = steps.findIndex(
      (step: { name?: string }) => step.name === 'Qualify governed PR branch cleanup',
    );
    const typecheckIndex = steps.findIndex(
      (step: { name?: string }) => step.name === 'Typecheck release and runtime sources',
    );
    expect(typecheckIndex).toBeGreaterThanOrEqual(0);
    expect(index).toBeGreaterThan(typecheckIndex);
    expect(index).toBeLessThan(
      steps.findIndex(
        (step: { name?: string }) =>
          step.name === 'Build unsigned PR or development archive and run unpacked smoke',
      ),
    );
    const qualification = steps[index];
    expect(qualification.name).toBe('Qualify governed PR branch cleanup');
    const scopes = [...qualification.run.matchAll(/--project\s+(@openslack\/[^\s]+)/g)].map(
      (match) => match[1],
    );
    expect(new Set(scopes)).toEqual(
      new Set([
        '@openslack/core',
        '@openslack/github',
        '@openslack/delivery',
        '@openslack/pr',
        '@openslack/runtime',
        '@openslack/collaboration',
        '@openslack/cli',
      ]),
    );
    expect(qualification.run.startsWith('bunx vitest run')).toBe(true);
    expect(qualification.run).not.toContain('__tests__/');
    expect(qualification.if).toBeUndefined();
    expect(steps[index + 1]).toEqual({
      name: 'Set up Go for cleanup broker components',
      if: "${{ matrix.target == 'linux-x64' }}",
      uses: 'actions/setup-go@924ae3a1cded613372ab5595356fb5720e22ba16',
      with: { 'go-version': '1.26.5', cache: false },
    });
    expect(steps[index + 2]).toEqual({
      name: 'Validate cleanup broker components',
      if: "${{ matrix.target == 'linux-x64' }}",
      'working-directory': 'services/cleanup-broker',
      env: { GOWORK: 'off' },
      run: 'go test -race ./... -count=1',
    });
    expect(steps[index + 3]).toEqual({
      name: 'Build pinned cleanup executor candidate',
      if: "${{ matrix.target == 'linux-x64' }}",
      run: 'bun scripts/cleanup-broker/build-executor.ts --outdir /tmp/openslack-cleanup-executor-candidate',
    });
    expect(steps[index + 4]).toEqual({
      name: 'Verify Go to pinned executor protocol',
      if: "${{ matrix.target == 'linux-x64' }}",
      'working-directory': 'services/cleanup-broker',
      env: {
        GOWORK: 'off',
        CLEANUP_EXECUTOR_BUNDLE: '/tmp/openslack-cleanup-executor-candidate/executor.mjs',
      },
      run: 'go test -race -tags=integration ./internal/runner -count=1',
    });
    expect(steps[index + 5]).toEqual({
      name: 'Verify cleanup executor input contract',
      run: 'bunx vitest run packages/pr/src/__tests__/cleanup-broker-executor.test.ts -t "fixed executor boundary"',
    });
    expect(steps[index + 6]).toEqual({
      name: 'Qualify cleanup executor fixture composition',
      if: "${{ matrix.target == 'linux-x64' }}",
      run: 'bunx vitest run packages/pr/src/__tests__/cleanup-broker-executor.test.ts -t "private FD fixture composition"',
    });
    expect(steps[index + 7]).toEqual({
      name: 'Qualify notification blob storage races',
      run: [
        'bunx vitest run',
        'packages/github/src/__tests__/notification-blob-store.test.ts',
        'packages/github/src/__tests__/notification-blob-store-race.test.ts',
      ].join(' '),
    });
  });

  it('packages release guides from their canonical user-documentation paths', () => {
    expect(build).toContain("join(root, 'docs', 'user', 'guides', file)");
    expect(build).not.toContain("join(root, 'docs', 'guides', file)");
  });

  it('requires trusted signatures for tags and never clobbers release assets', () => {
    expect(workflow).toContain('--require-signature');
    expect(workflow).toContain('OPENSLACK_RELEASE_SIGNING_PRIVATE_KEY');
    expect(workflow).toContain('OPENSLACK_RELEASE_TRUSTED_PUBLIC_KEY');
    expect(workflow).toContain('immutable-assets.ts');
    expect(workflow).toContain('GITHUB_REF_NAME');
    expect(workflow).toContain('package version v${package_version}');
    expect(workflow).toContain('oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6');
    expect(workflow).not.toContain('setup-bun@v2');
    expect(workflow).not.toContain('--clobber');
    expect(workflow).toContain("if: ${{ matrix.target == 'windows-x64' }}");
    expect(workflow).toContain(
      'bunx vitest run packages/workflows/src/__tests__/workflow-control-shadow-journal.test.ts',
    );
  });
});
