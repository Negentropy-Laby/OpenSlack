import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { Pool } from 'pg';
import {
  LocalWorkflowEffectApprovalStore,
  WorkflowAuthoringPostgresRepository,
} from '@openslack/workflows';
import {
  createOpenSlackMcpContext,
  isWorkflowAuthoringPrincipal,
  type OpenSlackMcpContext,
} from './context.js';
import { createGovernedPlanCollaborationAuditSink } from './audit.js';
import { MIN_WORKFLOW_DECISION_TIMEOUT_MS } from './core.js';
import { createMtlsMcpHttpAuthorizer } from './http-auth.js';
import { sameGovernedPath } from './path-equivalence.js';
import { openPersistentMcpHttpAuditSink, type PersistentMcpHttpAuditSink } from './http-audit.js';
import type { OpenSlackMcpHttpAuditEvent, OpenSlackMcpHttpPrincipal } from './http-host.js';
import { openSqliteMcpHttpQuota, type SqliteMcpHttpQuota } from './http-quota.js';
import { openPostgresMcpHttpQuota, type PostgresMcpHttpQuota } from './http-quota-postgres.js';
import { createOpenSlackMcpHttpsServer } from './http-tls.js';
import { createOidcMcpHttpAuthorizer } from './http-oidc.js';
import { createOidcJwksProvider } from './oidc-jwks.js';
import { createReadOnlyOperatorApplicationContext } from './operator-context.js';
import { createOpenSlackAgentBoundMutationComposition } from './governed-composition.js';
import type { OpenSlackGovernedMutationPort } from './mutations.js';
import {
  createRemoteHumanAttestationBroker,
  createRemoteHumanAttestationRoute,
  type RemoteHumanAttestationBroker,
} from './remote-human-attestation.js';
import {
  createOpenSlackWorkflowApprovalPort,
  type OpenSlackWorkflowApprovalPort,
} from './workflow-approvals.js';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;
const SAFE_SCOPE = /^[a-z][a-z0-9_.:-]{1,127}$/u;
const INTEGER = /^[0-9]{1,9}$/u;
// Helm renders small YAML floats (for example 0.000001) in exponent form.
const POSITIVE_DECIMAL = /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?(?:[eE][+-]?[0-9]{1,2})?$/u;
const MAX_POLICY_BYTES = 1024 * 1024;

export interface OpenSlackMcpHttpServiceConfig {
  readonly listenHost: string;
  readonly listenPort: number;
  readonly workspaceRoot: string;
  readonly workspaceId: string;
  readonly tenantId: string;
  readonly subject: string;
  readonly scopes: readonly string[];
  readonly certificateSha256: string;
  readonly keyPath: string;
  readonly certPath: string;
  readonly caPath: string;
  readonly auditPath: string;
  readonly quotaBackend: 'sqlite' | 'postgres';
  readonly quotaPath?: string;
  readonly quotaCapacity: number;
  readonly quotaRefillPerSecond: number;
  readonly scopePolicyPath: string;
  readonly shutdownTimeoutMs: number;
  readonly workflowApprovalTimeoutMs: number;
  readonly workflowAuthoringTimeoutMs: number;
  readonly oidc?: Readonly<{ issuer: string; audience: string }>;
  readonly authoring?: Readonly<{ databaseUrl: string; scopeId: string; scratchDir: string }>;
  readonly governed?: Readonly<{
    principalRef: string;
    stateRoot: string;
    provider: 'webhook';
    human?: Readonly<{ principalId: string; certificateSha256: string }>;
  }>;
  readonly quotaPostgres?: Readonly<{ databaseUrl: string }>;
}

export interface OpenSlackMcpHttpServiceDependencies {
  /** Test seam for OIDC discovery/JWKS transport; production uses global fetch. */
  readonly fetchOidc?: (input: string, init?: RequestInit) => Promise<Response>;
}

function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`MCP_HTTP_SERVICE_CONFIG_INVALID:${name}`);
  return value;
}

function pathValue(environment: NodeJS.ProcessEnv, name: string): string {
  const value = required(environment, name);
  if (!isAbsolute(value) || normalize(value) !== value || value.includes('\0')) {
    throw new Error(`MCP_HTTP_SERVICE_CONFIG_INVALID:${name}`);
  }
  return resolve(value);
}

/** Closed environment schema; unknown OPENSLACK_MCP_* variables are rejected. */
export function parseOpenSlackMcpHttpServiceEnvironment(
  environment: NodeJS.ProcessEnv,
): OpenSlackMcpHttpServiceConfig {
  const allowed = new Set([
    'OPENSLACK_MCP_LISTEN_HOST',
    'OPENSLACK_MCP_LISTEN_PORT',
    'OPENSLACK_MCP_WORKSPACE_ROOT',
    'OPENSLACK_MCP_WORKSPACE_ID',
    'OPENSLACK_MCP_TENANT_ID',
    'OPENSLACK_MCP_SUBJECT',
    'OPENSLACK_MCP_SCOPES',
    'OPENSLACK_MCP_CLIENT_CERTIFICATE_SHA256',
    'OPENSLACK_MCP_TLS_KEY_FILE',
    'OPENSLACK_MCP_TLS_CERT_FILE',
    'OPENSLACK_MCP_TLS_CA_FILE',
    'OPENSLACK_MCP_AUDIT_FILE',
    'OPENSLACK_MCP_QUOTA_FILE',
    'OPENSLACK_MCP_QUOTA_BACKEND',
    'OPENSLACK_MCP_QUOTA_CAPACITY',
    'OPENSLACK_MCP_QUOTA_REFILL_PER_SECOND',
    'OPENSLACK_MCP_SCOPE_POLICY_FILE',
    'OPENSLACK_MCP_SHUTDOWN_TIMEOUT_MS',
    'OPENSLACK_MCP_OIDC_ISSUER',
    'OPENSLACK_MCP_OIDC_AUDIENCE',
    'OPENSLACK_MCP_AUTHORING_ENABLED',
    'OPENSLACK_MCP_AUTHORING_SCRATCH_DIR',
    'OPENSLACK_MCP_AUTHORING_TIMEOUT_MS',
    'OPENSLACK_MCP_HUMAN_APPROVAL_TIMEOUT_MS',
    'OPENSLACK_MCP_DATABASE_URL',
    'OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF',
    'OPENSLACK_MCP_GOVERNED_STATE_ROOT',
    'OPENSLACK_MCP_HUMAN_PRINCIPAL_ID',
    'OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256',
  ]);
  for (const name of Object.keys(environment)) {
    if (name.startsWith('OPENSLACK_MCP_') && !allowed.has(name)) {
      throw new Error(`MCP_HTTP_SERVICE_CONFIG_INVALID:${name}`);
    }
  }
  const listenHost = environment.OPENSLACK_MCP_LISTEN_HOST?.trim() ?? '127.0.0.1';
  if (isIP(listenHost) === 0) throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:listenHost');
  const portText = environment.OPENSLACK_MCP_LISTEN_PORT?.trim() ?? '8443';
  const listenPort = INTEGER.test(portText) ? Number(portText) : 0;
  if (listenPort < 1 || listenPort > 65535)
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:listenPort');
  const workspaceRoot = pathValue(environment, 'OPENSLACK_MCP_WORKSPACE_ROOT');
  const workspaceId = required(environment, 'OPENSLACK_MCP_WORKSPACE_ID');
  const tenantId = required(environment, 'OPENSLACK_MCP_TENANT_ID');
  if (!SAFE_ID.test(workspaceId) || !SAFE_ID.test(tenantId)) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:identity');
  }
  const subject = required(environment, 'OPENSLACK_MCP_SUBJECT');
  if (subject.length > 256 || /[\u0000-\u001f]/u.test(subject)) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:subject');
  }
  const scopes = [
    ...new Set(
      required(environment, 'OPENSLACK_MCP_SCOPES')
        .split(',')
        .map((scope) => scope.trim())
        .filter(Boolean),
    ),
  ];
  if (scopes.length === 0 || !scopes.every((scope) => SAFE_SCOPE.test(scope))) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:scopes');
  }
  const certificateSha256 = required(environment, 'OPENSLACK_MCP_CLIENT_CERTIFICATE_SHA256');
  const normalizedFingerprint = certificateSha256
    .toLowerCase()
    .replace(/^sha256:/u, '')
    .replaceAll(':', '');
  if (!/^[0-9a-f]{64}$/u.test(normalizedFingerprint)) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:certificate');
  }
  const capacityText = environment.OPENSLACK_MCP_QUOTA_CAPACITY?.trim() ?? '60';
  const refillText = environment.OPENSLACK_MCP_QUOTA_REFILL_PER_SECOND?.trim() ?? '1';
  const shutdownText = environment.OPENSLACK_MCP_SHUTDOWN_TIMEOUT_MS?.trim() ?? '10000';
  const authoringTimeoutText = environment.OPENSLACK_MCP_AUTHORING_TIMEOUT_MS?.trim() ?? '330000';
  const approvalTimeoutText =
    environment.OPENSLACK_MCP_HUMAN_APPROVAL_TIMEOUT_MS?.trim() ?? '300000';
  if (
    !INTEGER.test(capacityText) ||
    !POSITIVE_DECIMAL.test(refillText) ||
    !INTEGER.test(shutdownText) ||
    !INTEGER.test(authoringTimeoutText) ||
    !INTEGER.test(approvalTimeoutText)
  ) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:numeric');
  }
  const quotaCapacity = Number(capacityText);
  const quotaRefillPerSecond = Number(refillText);
  const shutdownTimeoutMs = Number(shutdownText);
  const workflowAuthoringTimeoutMs = Number(authoringTimeoutText);
  const workflowApprovalTimeoutMs = Number(approvalTimeoutText);
  if (
    quotaCapacity < 1 ||
    quotaCapacity > 100_000 ||
    !Number.isFinite(quotaRefillPerSecond) ||
    quotaRefillPerSecond <= 0 ||
    quotaRefillPerSecond > 100_000 ||
    shutdownTimeoutMs < 100 ||
    shutdownTimeoutMs > 60_000 ||
    workflowAuthoringTimeoutMs < MIN_WORKFLOW_DECISION_TIMEOUT_MS ||
    workflowAuthoringTimeoutMs > 3_600_000 ||
    workflowApprovalTimeoutMs < MIN_WORKFLOW_DECISION_TIMEOUT_MS ||
    workflowApprovalTimeoutMs > 3_600_000
  ) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:numeric');
  }
  const quotaBackendText = environment.OPENSLACK_MCP_QUOTA_BACKEND?.trim() ?? 'sqlite';
  if (quotaBackendText !== 'sqlite' && quotaBackendText !== 'postgres') {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:quotaBackend');
  }
  const quotaBackend: 'sqlite' | 'postgres' = quotaBackendText;
  let quotaPath: string | undefined;
  if (quotaBackend === 'sqlite') {
    quotaPath = pathValue(environment, 'OPENSLACK_MCP_QUOTA_FILE');
  } else if (environment.OPENSLACK_MCP_QUOTA_FILE !== undefined) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:quotaBackend');
  }
  const oidcIssuer = environment.OPENSLACK_MCP_OIDC_ISSUER?.trim();
  const oidcAudience = environment.OPENSLACK_MCP_OIDC_AUDIENCE?.trim();
  let oidc: Readonly<{ issuer: string; audience: string }> | undefined;
  if (oidcIssuer !== undefined || oidcAudience !== undefined) {
    if (!oidcIssuer || !oidcAudience || oidcAudience.length > 512) {
      throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:oidc');
    }
    let parsedIssuer: URL;
    try {
      parsedIssuer = new URL(oidcIssuer);
    } catch {
      throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:oidc');
    }
    if (
      parsedIssuer.protocol !== 'https:' ||
      parsedIssuer.username !== '' ||
      parsedIssuer.password !== '' ||
      parsedIssuer.search !== '' ||
      parsedIssuer.hash !== '' ||
      oidcIssuer.endsWith('/') ||
      /[\u0000-\u001f]/u.test(oidcAudience)
    ) {
      throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:oidc');
    }
    oidc = Object.freeze({ issuer: oidcIssuer, audience: oidcAudience });
  }
  const authoringEnabled = environment.OPENSLACK_MCP_AUTHORING_ENABLED?.trim();
  const authoringScratchDirText = environment.OPENSLACK_MCP_AUTHORING_SCRATCH_DIR?.trim();
  const authoringTimeoutConfigured = environment.OPENSLACK_MCP_AUTHORING_TIMEOUT_MS !== undefined;
  const databaseUrl = environment.OPENSLACK_MCP_DATABASE_URL?.trim();
  if (authoringEnabled !== undefined && authoringEnabled !== '0' && authoringEnabled !== '1') {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:authoring');
  }
  let authoring: Readonly<{ databaseUrl: string; scopeId: string; scratchDir: string }> | undefined;
  let quotaPostgres: Readonly<{ databaseUrl: string }> | undefined;
  if (authoringEnabled === '1' || quotaBackend === 'postgres') {
    const invalid =
      authoringEnabled === '1'
        ? 'MCP_HTTP_SERVICE_CONFIG_INVALID:authoring'
        : 'MCP_HTTP_SERVICE_CONFIG_INVALID:quotaBackend';
    if (!databaseUrl || databaseUrl.length > 4096 || /[\u0000-\u0020]/u.test(databaseUrl)) {
      throw new Error(invalid);
    }
    let database: URL;
    try {
      database = new URL(databaseUrl);
    } catch {
      throw new Error(invalid);
    }
    if (
      !['postgres:', 'postgresql:'].includes(database.protocol) ||
      database.hostname === '' ||
      database.username === '' ||
      database.pathname.length < 2
    ) {
      throw new Error(invalid);
    }
    if (authoringEnabled === '1') {
      const scopeId = `authoring-${createHash('sha256')
        .update(`${tenantId}\u0000${workspaceId}`, 'utf8')
        .digest('hex')
        .slice(0, 32)}`;
      const scratchDir =
        authoringScratchDirText === undefined
          ? join(tmpdir(), 'openslack-authoring')
          : pathValue(environment, 'OPENSLACK_MCP_AUTHORING_SCRATCH_DIR');
      authoring = Object.freeze({ databaseUrl, scopeId, scratchDir });
    } else {
      quotaPostgres = Object.freeze({ databaseUrl });
    }
  } else if (databaseUrl !== undefined || authoringScratchDirText !== undefined) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:authoring');
  }
  if (authoringTimeoutConfigured && authoringEnabled !== '1') {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:authoring');
  }
  if (authoringEnabled === '1' && !isWorkflowAuthoringPrincipal(subject)) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:subject');
  }
  const governedPrincipalRef = environment.OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF?.trim();
  const governedStateRootText = environment.OPENSLACK_MCP_GOVERNED_STATE_ROOT?.trim();
  let governed:
    | Readonly<{
        principalRef: string;
        stateRoot: string;
        provider: 'webhook';
        human?: Readonly<{ principalId: string; certificateSha256: string }>;
      }>
    | undefined;
  if (governedPrincipalRef !== undefined || governedStateRootText !== undefined) {
    if (
      !governedPrincipalRef ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(governedPrincipalRef) ||
      !governedStateRootText ||
      authoringEnabled === '1' ||
      subject !== governedPrincipalRef
    ) {
      throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:governed');
    }
    governed = Object.freeze({
      principalRef: governedPrincipalRef,
      stateRoot: pathValue(environment, 'OPENSLACK_MCP_GOVERNED_STATE_ROOT'),
      provider: 'webhook' as const,
    });
  }
  const humanPrincipalId = environment.OPENSLACK_MCP_HUMAN_PRINCIPAL_ID?.trim();
  const humanCertificateText = environment.OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256?.trim();
  const approvalTimeoutConfigured =
    environment.OPENSLACK_MCP_HUMAN_APPROVAL_TIMEOUT_MS !== undefined;
  if (humanPrincipalId !== undefined || humanCertificateText !== undefined) {
    if (
      governed === undefined ||
      !humanPrincipalId ||
      !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(humanPrincipalId) ||
      humanPrincipalId === governed.principalRef ||
      !humanCertificateText
    ) {
      throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:humanAttestation');
    }
    const humanFingerprint = humanCertificateText
      .toLowerCase()
      .replace(/^sha256:/u, '')
      .replaceAll(':', '');
    if (!/^[0-9a-f]{64}$/u.test(humanFingerprint) || humanFingerprint === normalizedFingerprint) {
      throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:humanAttestation');
    }
    governed = Object.freeze({
      ...governed,
      human: Object.freeze({
        principalId: humanPrincipalId,
        certificateSha256: humanFingerprint,
      }),
    });
  }
  if (approvalTimeoutConfigured && governed?.human === undefined) {
    throw new Error('MCP_HTTP_SERVICE_CONFIG_INVALID:humanAttestation');
  }
  return Object.freeze({
    listenHost,
    listenPort,
    workspaceRoot,
    workspaceId,
    tenantId,
    subject,
    scopes: Object.freeze(scopes),
    certificateSha256: normalizedFingerprint,
    keyPath: pathValue(environment, 'OPENSLACK_MCP_TLS_KEY_FILE'),
    certPath: pathValue(environment, 'OPENSLACK_MCP_TLS_CERT_FILE'),
    caPath: pathValue(environment, 'OPENSLACK_MCP_TLS_CA_FILE'),
    auditPath: pathValue(environment, 'OPENSLACK_MCP_AUDIT_FILE'),
    quotaBackend,
    ...(quotaPath === undefined ? {} : { quotaPath }),
    quotaCapacity,
    quotaRefillPerSecond,
    scopePolicyPath: pathValue(environment, 'OPENSLACK_MCP_SCOPE_POLICY_FILE'),
    shutdownTimeoutMs,
    workflowApprovalTimeoutMs,
    workflowAuthoringTimeoutMs,
    ...(oidc === undefined ? {} : { oidc }),
    ...(authoring === undefined ? {} : { authoring }),
    ...(governed === undefined ? {} : { governed }),
    ...(quotaPostgres === undefined ? {} : { quotaPostgres }),
  });
}

async function ensureGovernedStateRoot(path: string): Promise<string> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = await lstat(path);
  const real = await realpath(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !sameGovernedPath(real, path)) {
    throw new Error('MCP_HTTP_SERVICE_GOVERNED_UNAVAILABLE');
  }
  return real;
}

async function loadScopePolicy(path: string): Promise<Readonly<Record<string, readonly string[]>>> {
  let handle;
  try {
    const parent = await realpath(dirname(path));
    const resolved = await realpath(path);
    const contained = relative(parent, resolved);
    if (
      contained === '' ||
      contained === '..' ||
      contained.startsWith(`..${sep}`) ||
      isAbsolute(contained)
    ) {
      throw new Error('invalid');
    }
    const before = await lstat(resolved);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.size < 2 ||
      before.size > MAX_POLICY_BYTES
    ) {
      throw new Error('invalid');
    }
    handle = await open(resolved, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('invalid');
    const parsed: unknown = JSON.parse(await handle.readFile({ encoding: 'utf8' }));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('invalid');
    const policy: Record<string, readonly string[]> = {};
    for (const [tool, scopes] of Object.entries(parsed)) {
      if (
        !Array.isArray(scopes) ||
        scopes.length === 0 ||
        !scopes.every((scope) => typeof scope === 'string' && SAFE_SCOPE.test(scope))
      ) {
        throw new Error('invalid');
      }
      policy[tool] = Object.freeze([...scopes]);
    }
    return Object.freeze(policy);
  } catch {
    throw new Error('MCP_HTTP_SERVICE_SCOPE_POLICY_INVALID');
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface OpenSlackMcpHttpService {
  readonly host: string;
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

export function formatMcpHttpOrigin(
  address: Pick<AddressInfo, 'address' | 'family' | 'port'>,
): string {
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return `https://${host}:${address.port}`;
}

export async function startOpenSlackMcpHttpServiceFromEnvironment(
  environment: NodeJS.ProcessEnv,
  dependencies: OpenSlackMcpHttpServiceDependencies = {},
): Promise<OpenSlackMcpHttpService> {
  const config = parseOpenSlackMcpHttpServiceEnvironment(environment);
  const policy = await loadScopePolicy(config.scopePolicyPath);
  const principal: OpenSlackMcpHttpPrincipal = Object.freeze({
    subject: config.subject,
    workspaceId: config.workspaceId,
    tenantId: config.tenantId,
    scopes: Object.freeze([...config.scopes]),
  });
  // Reuse the production exact-tool authorizer for its closed policy validation.
  const { createScopedToolAuthorizer } = await import('./http-host.js');
  const authorizeTool = createScopedToolAuthorizer(policy);
  let audit: PersistentMcpHttpAuditSink | undefined;
  let quota: SqliteMcpHttpQuota | PostgresMcpHttpQuota | undefined;
  let databasePool: Pool | undefined;
  let humanBroker: RemoteHumanAttestationBroker | undefined;
  try {
    audit = await openPersistentMcpHttpAuditSink({ path: config.auditPath });
    const persistentAudit = audit;
    const databaseUrl = config.authoring?.databaseUrl ?? config.quotaPostgres?.databaseUrl;
    if (databaseUrl !== undefined) {
      databasePool = new Pool({
        connectionString: databaseUrl,
        max: 4,
        connectionTimeoutMillis: 5_000,
      });
      databasePool.on('error', () => undefined);
    }
    if (config.quotaBackend === 'postgres') {
      if (databasePool === undefined) throw new Error('MCP_HTTP_SERVICE_QUOTA_UNAVAILABLE');
      try {
        quota = await openPostgresMcpHttpQuota({
          pool: databasePool,
          capacity: config.quotaCapacity,
          refillPerSecond: config.quotaRefillPerSecond,
        });
      } catch {
        throw new Error('MCP_HTTP_SERVICE_QUOTA_UNAVAILABLE');
      }
    } else {
      quota = openSqliteMcpHttpQuota({
        path: config.quotaPath!,
        capacity: config.quotaCapacity,
        refillPerSecond: config.quotaRefillPerSecond,
      });
    }
    let authoringRepository: WorkflowAuthoringPostgresRepository | undefined;
    if (config.authoring !== undefined) {
      if (databasePool === undefined) throw new Error('MCP_HTTP_SERVICE_AUTHORING_UNAVAILABLE');
      authoringRepository = new WorkflowAuthoringPostgresRepository({
        pool: databasePool,
        scopeId: config.authoring.scopeId,
      });
      try {
        await authoringRepository.initialize();
      } catch {
        throw new Error('MCP_HTTP_SERVICE_AUTHORING_UNAVAILABLE');
      }
    }
    let governedMutations: OpenSlackGovernedMutationPort | undefined;
    let governedStateRootReal: string | undefined;
    let readGovernedPlans:
      | Awaited<
          ReturnType<typeof createOpenSlackAgentBoundMutationComposition>
        >['readGovernedPlans']
      | undefined;
    if (config.governed !== undefined) {
      try {
        governedStateRootReal = await ensureGovernedStateRoot(config.governed.stateRoot);
        const composition = await createOpenSlackAgentBoundMutationComposition({
          workspaceRoot: config.workspaceRoot,
          stateRoot: governedStateRootReal,
          principalRef: config.governed.principalRef,
          provider: config.governed.provider,
          workspaceIdAssertion: config.workspaceId,
        });
        if (composition.authority.workspaceId !== config.workspaceId) {
          throw new Error('MCP_HTTP_SERVICE_GOVERNED_UNAVAILABLE');
        }
        governedMutations = composition.governedMutations;
        readGovernedPlans = composition.readGovernedPlans;
      } catch {
        throw new Error('MCP_HTTP_SERVICE_GOVERNED_UNAVAILABLE');
      }
    }
    let workflowApprovalAuthority: OpenSlackWorkflowApprovalPort | undefined;
    let humanAttestation: ReturnType<typeof createRemoteHumanAttestationRoute> | undefined;
    if (config.governed?.human !== undefined) {
      const human = config.governed.human;
      try {
        const humanStateRoot = governedStateRootReal ?? config.governed.stateRoot;
        humanBroker = createRemoteHumanAttestationBroker({
          stateRoot: humanStateRoot,
          workspaceId: config.workspaceId,
          humanPrincipalId: human.principalId,
        });
        const approvalStore = new LocalWorkflowEffectApprovalStore(
          join(humanStateRoot, '.openslack.local', 'workflows', 'effect-approvals'),
          humanBroker.authority,
        );
        workflowApprovalAuthority = createOpenSlackWorkflowApprovalPort({
          store: approvalStore,
          attestation: humanBroker.attestation,
          audit: createGovernedPlanCollaborationAuditSink(humanStateRoot),
        });
        const authorizeHumanCertificate = createMtlsMcpHttpAuthorizer([
          {
            certificateSha256: human.certificateSha256,
            principal: {
              subject: human.principalId,
              workspaceId: config.workspaceId,
              tenantId: config.tenantId,
              scopes: ['human:attest'],
            },
          },
        ]);
        humanAttestation = createRemoteHumanAttestationRoute({
          broker: humanBroker,
          authorizeHuman: async (request) => {
            const asserted = await authorizeHumanCertificate(request);
            if (
              asserted === undefined ||
              asserted.subject !== human.principalId ||
              asserted.workspaceId !== config.workspaceId ||
              asserted.tenantId !== config.tenantId
            ) {
              return undefined;
            }
            return {
              subject: asserted.subject,
              workspaceId: asserted.workspaceId,
              tenantId: asserted.tenantId,
            };
          },
          audit: (event) => persistentAudit.write(event),
        });
      } catch {
        await humanBroker?.close().catch(() => undefined);
        throw new Error('MCP_HTTP_SERVICE_HUMAN_ATTESTATION_UNAVAILABLE');
      }
    }
    const authorize = createMtlsMcpHttpAuthorizer([
      { certificateSha256: config.certificateSha256, principal },
    ]);
    const oidcAuthorize =
      config.oidc === undefined
        ? undefined
        : createOidcMcpHttpAuthorizer({
            issuer: config.oidc.issuer,
            audience: config.oidc.audience,
            jwks: createOidcJwksProvider({
              issuer: config.oidc.issuer,
              ...(dependencies.fetchOidc === undefined ? {} : { fetch: dependencies.fetchOidc }),
            }),
          });
    const fixedAudit = persistentAudit;
    const service = await createOpenSlackMcpHttpsServer({
      tls: { keyPath: config.keyPath, certPath: config.certPath, caPath: config.caPath },
      shutdownTimeoutMs: config.shutdownTimeoutMs,
      workflowApprovalTimeoutMs: config.workflowApprovalTimeoutMs,
      workflowAuthoringTimeoutMs: config.workflowAuthoringTimeoutMs,
      ...(humanAttestation === undefined ? {} : { humanAttestation }),
      authorize: async (request: IncomingMessage) => {
        const authenticated = await authorize(request);
        if (
          authenticated === undefined ||
          authenticated.subject !== config.subject ||
          authenticated.workspaceId !== config.workspaceId ||
          authenticated.tenantId !== config.tenantId
        ) {
          return undefined;
        }
        if (oidcAuthorize !== undefined) {
          const asserted = await oidcAuthorize(request);
          if (
            asserted === undefined ||
            asserted.subject !== authenticated.subject ||
            asserted.workspaceId !== authenticated.workspaceId ||
            asserted.tenantId !== authenticated.tenantId ||
            !authenticated.scopes.every((scope) => asserted.scopes.includes(scope))
          ) {
            return undefined;
          }
        }
        return authenticated;
      },
      authorizeTool,
      createContext: async (authenticated): Promise<OpenSlackMcpContext> => {
        if (
          authenticated.workspaceId !== config.workspaceId ||
          authenticated.tenantId !== config.tenantId
        ) {
          throw new Error('MCP_HTTP_SERVICE_PRINCIPAL_MISMATCH');
        }
        return createOpenSlackMcpContext({
          workspaceRoot: config.workspaceRoot,
          operator: createReadOnlyOperatorApplicationContext(config.workspaceRoot),
          ...(config.governed === undefined
            ? {}
            : { governedStateRoot: governedStateRootReal ?? config.governed.stateRoot }),
          ...(readGovernedPlans === undefined ? {} : { readGovernedPlans }),
          ...(governedMutations === undefined ? {} : { governedMutations }),
          ...(workflowApprovalAuthority === undefined ? {} : { workflowApprovalAuthority }),
          ...(authoringRepository === undefined || config.authoring === undefined
            ? {}
            : {
                workflowAuthoringPrincipal: config.subject,
                workflowAuthoringRepository: authoringRepository,
                workflowAuthoringScratchDir: config.authoring.scratchDir,
              }),
        });
      },
      audit: (event: OpenSlackMcpHttpAuditEvent) => fixedAudit.write(event),
      rateLimit: (authenticated) => quota!.consume(authenticated),
    });
    try {
      await new Promise<void>((resolveListen, reject) => {
        service.server.once('error', reject);
        service.server.listen(config.listenPort, config.listenHost, () => {
          service.server.off('error', reject);
          resolveListen();
        });
      });
    } catch {
      await service.close().catch(() => undefined);
      throw new Error('MCP_HTTP_SERVICE_LISTEN_FAILED');
    }
    const address = service.server.address() as AddressInfo | null;
    if (address === null) {
      await service.close().catch(() => undefined);
      throw new Error('MCP_HTTP_SERVICE_LISTEN_FAILED');
    }
    let closeTask: Promise<void> | undefined;
    return Object.freeze({
      host: address.address,
      port: address.port,
      origin: formatMcpHttpOrigin(address),
      close(): Promise<void> {
        closeTask ??= (async () => {
          try {
            await humanBroker?.close().catch(() => undefined);
            await service.close();
          } finally {
            await quota?.close();
            await audit?.close().catch(() => undefined);
            await databasePool?.end().catch(() => undefined);
          }
        })();
        return closeTask;
      },
    });
  } catch (error) {
    await humanBroker?.close().catch(() => undefined);
    try {
      await quota?.close();
    } catch {
      // Preserve the original startup error.
    }
    await audit?.close().catch(() => undefined);
    await databasePool?.end().catch(() => undefined);
    throw error;
  }
}
