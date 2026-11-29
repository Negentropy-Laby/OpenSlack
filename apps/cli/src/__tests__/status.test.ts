import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { format as formatMarkdown } from 'prettier';
import {
  generateStatusDoc,
  inlineCodeCell,
  mapProductRegistryToStatusTuiFields,
  renderMarkdownTable,
  statusCommands,
} from '../commands/status.js';
import { getBuildInfo } from '../release/build-info.js';
import type { AttentionItem } from '@openslack/runtime';
import type { ModulesRegistry } from '@openslack/workspace';

const { mockRenderStatusTui } = vi.hoisted(() => ({
  mockRenderStatusTui: vi.fn(),
}));

vi.mock('@openslack/tui', () => {
  const mapStatusToViewModel = (data: { version: string }) => data;
  const renderPlainStatus = (model: { version: string }) => `Version: ${model.version}`;
  return { mapStatusToViewModel, renderPlainStatus, renderStatusTui: mockRenderStatusTui };
});

const mockReadModules = vi.fn(
  (): ModulesRegistry => ({
    schema: 'openslack.modules.v2',
    sourceSchema: 'openslack.modules.v2',
    modules: [
      {
        id: 'runtime',
        name: 'runtime',
        phase: '1',
        status: 'active',
        maturity: 'local_ready',
        operatorConfigured: false,
        externalBlockers: ['clean_machine_smoke_pending'],
        evidenceRefs: ['test:packages/runtime/src/__tests__'],
        tests: 42,
        packages: ['@openslack/runtime'],
      },
      {
        id: 'collaboration',
        name: 'collaboration',
        phase: '2',
        status: 'active',
        maturity: 'implemented',
        operatorConfigured: false,
        externalBlockers: [],
        evidenceRefs: ['test:packages/collaboration/src/__tests__'],
        tests: 30,
        packages: ['@openslack/collaboration'],
      },
    ],
    deferredWork: [],
  }),
);
const mockValidateModules = vi.fn(() => ({ valid: true, errors: [] }));
const mockGetTotalTests = vi.fn(() => 72);
const mockGetTotalTestFiles = vi.fn(() => 12);

vi.mock('@openslack/workspace', () => ({
  readModules: () => mockReadModules(),
  readProductModules: () => mockReadModules(),
  resolveWorkspaceContext: () => ({
    productHome: '/product',
    workspaceRoot: '/repo',
    projectStateRoot: '/repo/.openslack',
    localStateRoot: '/repo/.openslack.local',
    sourceCheckout: true,
    assetResolver: { readText: () => '' },
    config: {
      canonical_remote: {
        provider: 'github',
        owner: 'acme',
        repo: 'product',
        default_branch: 'main',
      },
    },
  }),
  validateModules: () => mockValidateModules(),
  getTotalTests: () => mockGetTotalTests(),
  getTotalTestFiles: () => mockGetTotalTestFiles(),
}));

const mockRecommendNextActions = vi.fn(() => [
  {
    priority: 3,
    title: '2 PRs blocked',
    action: 'Check what is blocking.',
    command: 'openslack pr doctor <n>',
  },
]);
const mockBuildSetupReport = vi.fn(() =>
  Promise.resolve({
    root: '/repo',
    generatedAt: new Date().toISOString(),
    dryRun: true,
    findings: [
      { id: 'repo-root', title: 'Workspace root', status: 'ok', detail: '/repo' },
      { id: 'git-remote', title: 'Git remote', status: 'ok', detail: 'origin configured' },
    ],
  }),
);

const mockGetAttentionItems = vi.fn<() => Promise<AttentionItem[]>>(() =>
  Promise.resolve([
    {
      type: 'pr',
      description: '2 PRs blocked',
      action: 'Check what is blocking the PR.',
      priority: 'medium',
    },
  ]),
);
const mockGetNextAction = vi.fn<(items: AttentionItem[]) => string>(
  () => '2 PRs blocked: Check what is blocking the PR.',
);

vi.mock('@openslack/runtime', () => ({
  recommendNextActions: () => mockRecommendNextActions(),
  buildSetupReport: () => mockBuildSetupReport(),
  getAttentionItems: () => mockGetAttentionItems(),
  getNextAction: (items: AttentionItem[]) => mockGetNextAction(items),
}));

const mockBuildDashboardProjection = vi.fn(() => ({
  generatedAt: new Date().toISOString(),
  sinceHours: 24,
  taskCounts: {},
  prCounts: {},
  blockerCount: 0,
  blockers: [],
  openHandoffs: 0,
  activeDecisions: 0,
  recentEvents: [],
  openHandoffDetails: [],
  activeDecisionDetails: [],
  appliedFilters: {},
}));

vi.mock('@openslack/collaboration', () => ({
  buildDashboardProjection: () => mockBuildDashboardProjection(),
}));

const mockDiagnoseAgentRuntime = vi.fn((_options?: unknown) => ({
  status: 'FAIL',
  readiness: 'not_configured',
  remediations: ['Configure an agent runtime provider.'],
  providers: { aby: {} },
}));

vi.mock('@openslack/agent-runtime', () => ({
  diagnoseAgentRuntime: (options: unknown) => mockDiagnoseAgentRuntime(options),
}));

const mockExecFileSync = vi.fn((file: string) => {
  if (file === 'gh') return '[]';
  return '';
});

vi.mock('node:child_process', () => ({
  execSync: vi.fn((command: string) => {
    if (command.includes('rev-list --count')) return '100';
    if (command.includes('rev-parse --short')) return 'abc1234';
    if (command.includes('log -1 --format=%s')) return 'test commit';
    if (command.includes('gh ')) {
      throw new Error('gh not available');
    }
    return '';
  }),
  execFileSync: (...args: unknown[]) => mockExecFileSync(...(args as [string])),
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true),
  readFileSync: vi.fn(() => ''),
  writeFileSync: vi.fn(),
}));

async function runStatus(format = 'standard'): Promise<string[]> {
  const command = statusCommands();
  const logs: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    logs.push(a.map(String).join(' '));
  });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  // Suppress process.exit inside the command handler
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);

  const args = ['node', 'openslack'];
  if (format !== 'standard') args.push('--format', format);
  await command.parseAsync(args, { from: 'node' });

  logSpy.mockRestore();
  errorSpy.mockRestore();
  exitSpy.mockRestore();
  return logs;
}

describe('status command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(['', ' tlsmlkem=0 '])(
    'applies the gh-only environment to both dashboard reads: %j',
    async (value) => {
      vi.stubEnv('GODEBUG', 'ambient-canary');
      vi.stubEnv('OPENSLACK_BOT_GH_GODEBUG', value);
      await runStatus();
      expect(mockExecFileSync).toHaveBeenCalledTimes(2);
      for (const args of mockExecFileSync.mock.calls as unknown as [
        string,
        string[],
        { env: NodeJS.ProcessEnv },
      ][]) {
        expect(args[0]).toBe('gh');
        expect(args[2].env.GODEBUG).toBe(value.trim() ? 'tlsmlkem=0' : undefined);
        expect(args[2].env.OPENSLACK_BOT_GH_GODEBUG).toBeUndefined();
      }
      expect(process.env.GODEBUG).toBe('ambient-canary');
    },
  );
  it('rejects invalid dashboard configuration without launching gh', async () => {
    vi.stubEnv('OPENSLACK_BOT_GH_GODEBUG', 'invalid-canary');
    await runStatus();
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('renders Needs Attention section', async () => {
    const logs = await runStatus();
    const output = logs.join('\n');
    expect(output).toContain('Needs Attention:');
  });

  it('uses the build metadata version in standard, plain, and TUI output', async () => {
    const expectedVersion = `v${getBuildInfo().version}`;

    const standardOutput = (await runStatus()).join('\n');
    expect(standardOutput).toContain(`Version:    ${expectedVersion}`);

    const plainOutput = (await runStatus('plain')).join('\n');
    expect(plainOutput).toContain(`Version: ${expectedVersion}`);

    await runStatus('tui');
    expect(mockRenderStatusTui).toHaveBeenCalledWith(
      expect.objectContaining({ version: expectedVersion }),
    );
  });

  it('reports agent runtime readiness separately from module status', async () => {
    const logs = await runStatus();
    const output = logs.join('\n');
    expect(output).toContain('Agent Runtime: not_configured');
    expect(output).toContain('Configure an agent runtime provider.');
  });

  it('renders lifecycle, maturity, operator configuration, blockers, and evidence independently', async () => {
    const mapped = mapProductRegistryToStatusTuiFields(mockReadModules());
    expect(mapped.modules[0]).toMatchObject({
      name: 'runtime',
      lifecycle: 'ACTIVE',
      maturity: 'LOCAL_READY',
      operatorConfigured: false,
    });
    expect(mapped.testSuite).toEqual({ totalTests: 72, totalFiles: 12 });

    const logs = await runStatus();
    const output = logs.join('\n');
    expect(output).toContain(
      'Lifecycle: ACTIVE | Maturity: LOCAL_READY | Declared operator baseline: NOT_CONFIGURED',
    );
    expect(output).toContain('External blockers: clean_machine_smoke_pending');
    expect(output).toContain('Evidence: test:packages/runtime/src/__tests__');
  });

  it('renders attention item with priority label', async () => {
    const logs = await runStatus();
    const output = logs.join('\n');
    expect(output).toContain('[MEDIUM]');
    expect(output).toContain('pr:');
    expect(output).toContain('2 PRs blocked');
  });

  it('renders Recommended Next Action line', async () => {
    const logs = await runStatus();
    const output = logs.join('\n');
    expect(output).toContain('Recommended Next Action:');
    expect(output).toContain('2 PRs blocked');
  });

  it('explains raw and module-attributed test counts separately', async () => {
    const logs = await runStatus();
    const output = logs.join('\n');
    expect(output).toContain(
      'Repository inventory from .openslack/modules.yaml, not a current execution result',
    );
    expect(output).toContain('Module-attributed counts (72 tests, 12 files)');

    const generated = generateStatusDoc('/repo');
    expect(generated).toContain('`test:packages/runtime/src/__tests__`');
    expect(generated).not.toContain('**tests**');
    expect(generated).toContain('## Test Inventory');
    expect(generated).not.toContain('## Test Suite');
    expect(generated).toContain(
      '72 Vitest tests across 12 test files are recorded in `.openslack/modules.yaml`.',
    );
    expect(generated).not.toContain('No failures recorded.');
    expect(await formatMarkdown(generated, { parser: 'markdown' })).toBe(generated);
    expect(inlineCodeCell('test:packages/runtime/src/__tests__')).toBe(
      '`test:packages/runtime/src/__tests__`',
    );
    expect(renderMarkdownTable(['Field'], [['Value']])).toBe(
      '<!-- prettier-ignore -->\n| Field |\n| ----- |\n| Value |',
    );
  });

  it('shows All clear when no attention items', async () => {
    mockGetAttentionItems.mockResolvedValueOnce([]);
    mockGetNextAction.mockReturnValueOnce('All clear — no immediate actions needed.');
    const logs = await runStatus();
    const output = logs.join('\n');
    expect(output).toContain('All clear');
  });

  it('calls getAttentionItems with context derived from setup and dashboard', async () => {
    await runStatus();
    expect(mockGetAttentionItems).toHaveBeenCalled();
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'gh',
      expect.arrayContaining(['--repo', 'acme/product']),
      expect.objectContaining({ cwd: '/repo' }),
    );
  });

  it('calls getNextAction with the attention items', async () => {
    await runStatus();
    expect(mockGetNextAction).toHaveBeenCalled();
  });

  it('renders multiple attention items with all priority labels', async () => {
    const multiItems: AttentionItem[] = [
      { type: 'health', description: 'Health failed', action: 'Run doctor', priority: 'high' },
      { type: 'pr', description: '2 PRs blocked', action: 'Check blockers', priority: 'medium' },
      { type: 'task', description: '5 tasks ready', action: 'Claim a task', priority: 'low' },
    ];
    mockGetAttentionItems.mockResolvedValueOnce(multiItems);
    const logs = await runStatus();
    const output = logs.join('\n');
    expect(output).toContain('[HIGH]');
    expect(output).toContain('[MEDIUM]');
    expect(output).toContain('[LOW]');
  });
});
