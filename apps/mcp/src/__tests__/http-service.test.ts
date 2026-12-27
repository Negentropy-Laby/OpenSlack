import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OPENSLACK_GOVERNED_MUTATION_TOOL_NAMES,
  OPENSLACK_READ_TOOL_NAMES,
  OPENSLACK_WORKFLOW_APPROVAL_TOOL_NAMES,
} from '@openslack/mcp-adapter';
import {
  createWorkflowEffectDecisionAuthority,
  LocalWorkflowEffectApprovalStore,
} from '@openslack/workflows';
import {
  formatMcpHttpOrigin,
  parseOpenSlackMcpHttpServiceEnvironment,
  startOpenSlackMcpHttpServiceFromEnvironment,
  type OpenSlackMcpHttpService,
} from '../http-service.js';

let directory = '';
let caCert = '';
let serverCert = '';
let serverKey = '';
let clientCert = '';
let clientKey = '';
let humanCert = '';
let humanKey = '';

function openssl(args: readonly string[]): void {
  const result = spawnSync('openssl', args, { cwd: directory, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('openssl certificate generation failed');
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'openslack-mcp-service-'));
  caCert = join(directory, 'ca.crt');
  const caKey = join(directory, 'ca.key');
  serverCert = join(directory, 'server.crt');
  serverKey = join(directory, 'server.key');
  clientCert = join(directory, 'client.crt');
  clientKey = join(directory, 'client.key');
  openssl([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    caKey,
    '-out',
    caCert,
    '-subj',
    '/CN=OpenSlack Service Test CA',
    '-days',
    '1',
  ]);
  openssl([
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    serverKey,
    '-out',
    join(directory, 'server.csr'),
    '-subj',
    '/CN=localhost',
  ]);
  writeFileSync(
    join(directory, 'server.ext'),
    'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n',
  );
  openssl([
    'x509',
    '-req',
    '-sha256',
    '-in',
    join(directory, 'server.csr'),
    '-CA',
    caCert,
    '-CAkey',
    caKey,
    '-CAcreateserial',
    '-out',
    serverCert,
    '-days',
    '1',
    '-extfile',
    join(directory, 'server.ext'),
  ]);
  openssl([
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    clientKey,
    '-out',
    join(directory, 'client.csr'),
    '-subj',
    '/CN=mcp-client',
  ]);
  writeFileSync(
    join(directory, 'client.ext'),
    'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n',
  );
  openssl([
    'x509',
    '-req',
    '-sha256',
    '-in',
    join(directory, 'client.csr'),
    '-CA',
    caCert,
    '-CAkey',
    caKey,
    '-CAcreateserial',
    '-out',
    clientCert,
    '-days',
    '1',
    '-extfile',
    join(directory, 'client.ext'),
  ]);
  chmodSync(serverKey, 0o600);
  chmodSync(clientKey, 0o600);
  humanCert = join(directory, 'human.crt');
  humanKey = join(directory, 'human.key');
  openssl([
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    humanKey,
    '-out',
    join(directory, 'human.csr'),
    '-subj',
    '/CN=mcp-human-reviewer',
  ]);
  openssl([
    'x509',
    '-req',
    '-sha256',
    '-in',
    join(directory, 'human.csr'),
    '-CA',
    caCert,
    '-CAkey',
    caKey,
    '-CAcreateserial',
    '-out',
    humanCert,
    '-days',
    '1',
    '-extfile',
    join(directory, 'client.ext'),
  ]);
  chmodSync(humanKey, 0o600);
}, 30_000);

afterAll(() => {
  if (directory !== '') rmSync(directory, { recursive: true, force: true });
});

function baseEnvironment(
  port: number,
  suffix: string,
  extraPolicy: Readonly<Record<string, readonly string[]>> = {},
): NodeJS.ProcessEnv {
  const policy = join(directory, `policy-${suffix}.json`);
  writeFileSync(
    policy,
    JSON.stringify({ openslack_list_work_items: ['workflow:read'], ...extraPolicy }),
    {
      mode: 0o644,
    },
  );
  return {
    OPENSLACK_MCP_LISTEN_HOST: '127.0.0.1',
    OPENSLACK_MCP_LISTEN_PORT: String(port),
    OPENSLACK_MCP_WORKSPACE_ROOT: process.cwd(),
    OPENSLACK_MCP_WORKSPACE_ID: 'workspace-test',
    OPENSLACK_MCP_TENANT_ID: 'tenant-test',
    OPENSLACK_MCP_SUBJECT: 'mcp-client-1',
    OPENSLACK_MCP_SCOPES: 'workflow:read, workflow:read',
    OPENSLACK_MCP_CLIENT_CERTIFICATE_SHA256: new X509Certificate(readFileSync(clientCert))
      .fingerprint256,
    OPENSLACK_MCP_TLS_KEY_FILE: serverKey,
    OPENSLACK_MCP_TLS_CERT_FILE: serverCert,
    OPENSLACK_MCP_TLS_CA_FILE: caCert,
    OPENSLACK_MCP_AUDIT_FILE: join(directory, `audit-${suffix}.jsonl`),
    OPENSLACK_MCP_QUOTA_FILE: join(directory, `quota-${suffix}.sqlite`),
    OPENSLACK_MCP_QUOTA_CAPACITY: '10',
    OPENSLACK_MCP_QUOTA_REFILL_PER_SECOND: '1',
    OPENSLACK_MCP_SCOPE_POLICY_FILE: policy,
    OPENSLACK_MCP_SHUTDOWN_TIMEOUT_MS: '1000',
  };
}

function createGovernedWorkspace(): {
  readonly workspaceRoot: string;
  readonly stateRoot: string;
  readonly principalRef: string;
  readonly workspaceId: string;
} {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const base = realpathSync(directory);
  const workspaceId = 'workspace-governed-http';
  const principalRef = 'remote-agent';
  const workspaceRoot = join(base, `governed-workspace-${randomUUID()}`);
  const stateRoot = join(base, `governed-state-${randomUUID()}`);
  mkdirSync(join(workspaceRoot, '.openslack', 'agents', 'registry'), { recursive: true });
  for (const name of ['agents/prompts', 'policies', 'tasks', 'leases', 'audit', 'collaboration']) {
    mkdirSync(join(workspaceRoot, '.openslack', name), { recursive: true });
  }
  writeFileSync(
    join(workspaceRoot, 'openslack.yaml'),
    [
      'schema: openslack.workspace.v1',
      `workspace_id: ${workspaceId}`,
      'name: Remote Governed MCP Test',
      'mode: normal',
      'canonical_remote:',
      '  provider: github',
      '  owner: test',
      '  repo: OpenSlack',
      '  default_branch: main',
      'workspace:',
      '  root: "."',
      '  state_root: ".openslack"',
      'product:',
      '  repo_role: managed',
      '  source_roots: []',
      '  protected_roots: []',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(workspaceRoot, '.openslack', 'agents', 'registry', `${principalRef}.yaml`),
    [
      'schema: openslack.agent_registry.v2',
      `agent_id: ${principalRef}`,
      'display_name: Remote Agent Principal',
      'identity:',
      `  uid: ${principalRef}-uid`,
      `  principal_id: principal:${principalRef}`,
      '  public_key_jwk: null',
      '  key_id: null',
      '  key_rotation:',
      '    last_rotated_at: null',
      '    rotation_interval_days: 90',
      '  status: active',
      'vendor:',
      '  provider: test',
      '  runtime: webhook',
      'employment:',
      '  status: active',
      '  hired_at: "2026-01-01T00:00:00.000Z"',
      'capabilities:',
      '  primary:',
      '    - scenario_governance',
      '  secondary: []',
      'repositories:',
      '  workspace_repo:',
      '    owner: test',
      '    repo: OpenSlack',
      '    default_branch: main',
      'permissions:',
      '  paths:',
      '    allow:',
      '      - "**"',
      '    deny: []',
      '  actions:',
      '    scenario.instantiate: allow',
      '    openslack.collaboration.recordEvent: allow',
      '  github:',
      '    can_create_pr: false',
      '    can_comment: false',
      '    can_approve: false',
      '    can_merge: false',
      '  max_risk_zone: yellow',
      'execution: {}',
      'output_contract:',
      '  must_create: []',
      '  may_create: []',
      '  must_not_create: []',
      'approval_rules:',
      '  require_human_approval_for: []',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(workspaceRoot, '.openslack', 'modules.yaml'),
    ['schema: openslack.modules.v2', 'vitest_tests: 1', 'vitest_files: 1', 'modules: []', ''].join(
      '\n',
    ),
  );
  const identityDirectory = join(workspaceRoot, '.openslack.local', 'agents', principalRef);
  mkdirSync(identityDirectory, { recursive: true });
  writeFileSync(
    join(identityDirectory, 'identity.yaml'),
    [
      'schema: openslack.agent_runtime_identity.v1',
      `agent_id: ${principalRef}`,
      `agent_uid: ${principalRef}-uid`,
      'run_id: RUN-remote-governed-http-001',
      'public_key_jwk: null',
      'key_id: null',
      'key_generated_at: null',
      'provider: webhook',
      'started_at: "2026-07-28T00:00:00.000Z"',
      '',
    ].join('\n'),
  );
  mkdirSync(join(workspaceRoot, 'scenarios'));
  cpSync(
    join(repositoryRoot, 'scenarios', 'software-delivery'),
    join(workspaceRoot, 'scenarios', 'software-delivery'),
    { recursive: true },
  );
  return { workspaceRoot, stateRoot, principalRef, workspaceId };
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function postMcp(
  port: number,
  body: unknown,
  path = '/mcp',
  bearer?: string,
): Promise<{ status: number; body: unknown }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        ca: readFileSync(caCert),
        cert: readFileSync(clientCert),
        key: readFileSync(clientKey),
        rejectUnauthorized: true,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(payload),
          ...(bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) });
          } catch {
            reject(new Error('invalid JSON response'));
          }
        });
      },
    );
    request.on('error', reject);
    request.end(payload);
  });
}

function humanRequest(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  useAgentCertificate = false,
): Promise<{ status: number; body: unknown }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        ca: readFileSync(caCert),
        cert: readFileSync(useAgentCertificate ? clientCert : humanCert),
        key: readFileSync(useAgentCertificate ? clientKey : humanKey),
        rejectUnauthorized: true,
        headers: {
          Accept: 'application/json',
          ...(payload === undefined
            ? {}
            : {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          try {
            resolve({
              status: response.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            });
          } catch {
            reject(new Error('invalid JSON response'));
          }
        });
      },
    );
    request.on('error', reject);
    request.end(payload);
  });
}

function authoringSpec(id = 'mcp-read-file'): Record<string, unknown> {
  return {
    schema: 'openslack.workflow_spec.v1',
    id,
    version: '0.1.0',
    description: 'Read one file through a validated capability node.',
    phases: [{ id: 'read', title: 'Read', detail: 'Read one file.' }],
    inputs: {},
    nodes: [
      {
        id: 'read-file',
        kind: 'tool',
        phase: 'read',
        config: {
          capability: 'repo.read',
          input: { path: { kind: 'literal', value: 'sample.txt' } },
        },
      },
      {
        id: 'output',
        kind: 'aggregate',
        phase: 'read',
        needs: ['read-file'],
        config: {
          fields: {
            content: { kind: 'node', nodeId: 'read-file', path: ['data', 'content'] },
          },
        },
      },
    ],
  };
}

describe('runnable MCP HTTPS service', () => {
  it('parses the closed environment schema and rejects unknown or unsafe settings', () => {
    const env = baseEnvironment(9443, 'parse');
    const config = parseOpenSlackMcpHttpServiceEnvironment(env);
    expect(config.listenPort).toBe(9443);
    expect(config.scopes).toEqual(['workflow:read']);
    expect(config.certificateSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({ ...env, OPENSLACK_MCP_UNKNOWN: 'x' }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:OPENSLACK_MCP_UNKNOWN');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({ ...env, OPENSLACK_MCP_LISTEN_PORT: '0' }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:listenPort');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({ ...env, OPENSLACK_MCP_LISTEN_HOST: 'not-an-ip' }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:listenHost');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_TLS_KEY_FILE: 'relative.pem',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:OPENSLACK_MCP_TLS_KEY_FILE');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_CLIENT_CERTIFICATE_SHA256: 'bad',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:certificate');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({ ...env, OPENSLACK_MCP_SCOPES: 'INVALID SCOPE' }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:scopes');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_OIDC_ISSUER: 'https://issuer.example',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:oidc');
    expect(
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_OIDC_ISSUER: 'https://issuer.example',
        OPENSLACK_MCP_OIDC_AUDIENCE: 'openslack-mcp',
      }).oidc,
    ).toEqual({ issuer: 'https://issuer.example', audience: 'openslack-mcp' });
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_AUTHORING_ENABLED: '1',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:authoring');
    const authoringBase = {
      ...env,
      OPENSLACK_MCP_AUTHORING_ENABLED: '1',
      OPENSLACK_MCP_DATABASE_URL: 'postgresql://user:pass@database.example/workflow',
    };
    for (const subject of ['agent@example.com', 'auth0|123', 'a', 'a'.repeat(129)]) {
      expect(() =>
        parseOpenSlackMcpHttpServiceEnvironment({
          ...authoringBase,
          OPENSLACK_MCP_SUBJECT: subject,
        }),
      ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:subject');
    }
    expect(
      parseOpenSlackMcpHttpServiceEnvironment({
        ...authoringBase,
        OPENSLACK_MCP_SUBJECT: 'agent.author-1:ok',
        OPENSLACK_MCP_AUTHORING_TIMEOUT_MS: '450000',
      }),
    ).toMatchObject({
      subject: 'agent.author-1:ok',
      workflowAuthoringTimeoutMs: 450_000,
      workflowApprovalTimeoutMs: 300_000,
    });
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_DATABASE_URL: 'postgresql://user@database.example/workflow',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:authoring');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_AUTHORING_ENABLED: '1',
        OPENSLACK_MCP_DATABASE_URL: 'http://database.example/workflow',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:authoring');
    const authoring = parseOpenSlackMcpHttpServiceEnvironment({
      ...env,
      OPENSLACK_MCP_AUTHORING_ENABLED: '1',
      OPENSLACK_MCP_DATABASE_URL: 'postgresql://user:pass@database.example/workflow',
    }).authoring;
    expect(authoring?.scopeId).toBe(
      `authoring-${createHash('sha256').update('tenant-test\u0000workspace-test').digest('hex').slice(0, 32)}`,
    );
    expect(authoring?.scratchDir).toBe(join(tmpdir(), 'openslack-authoring'));
    const explicitScratch = join(directory, 'authoring-scratch');
    expect(
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_AUTHORING_ENABLED: '1',
        OPENSLACK_MCP_DATABASE_URL: 'postgresql://user:pass@database.example/workflow',
        OPENSLACK_MCP_AUTHORING_SCRATCH_DIR: explicitScratch,
      }).authoring?.scratchDir,
    ).toBe(explicitScratch);
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_AUTHORING_SCRATCH_DIR: explicitScratch,
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:authoring');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_AUTHORING_ENABLED: '1',
        OPENSLACK_MCP_DATABASE_URL: 'postgresql://user:pass@database.example/workflow',
        OPENSLACK_MCP_AUTHORING_SCRATCH_DIR: 'relative/scratch',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:OPENSLACK_MCP_AUTHORING_SCRATCH_DIR');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_QUOTA_BACKEND: 'redis',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:quotaBackend');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_QUOTA_BACKEND: 'postgres',
        OPENSLACK_MCP_DATABASE_URL: 'postgresql://user@database.example/workflow',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:quotaBackend');
    const { OPENSLACK_MCP_QUOTA_FILE: _quotaFile, ...withoutQuotaFile } = env;
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...withoutQuotaFile,
        OPENSLACK_MCP_QUOTA_BACKEND: 'postgres',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:quotaBackend');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...withoutQuotaFile,
        OPENSLACK_MCP_QUOTA_BACKEND: 'postgres',
        OPENSLACK_MCP_DATABASE_URL: 'mysql://user@database.example/workflow',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:quotaBackend');
    const postgresQuota = parseOpenSlackMcpHttpServiceEnvironment({
      ...withoutQuotaFile,
      OPENSLACK_MCP_QUOTA_BACKEND: 'postgres',
      OPENSLACK_MCP_DATABASE_URL: 'postgresql://user:pass@database.example/workflow',
    });
    expect(postgresQuota.quotaBackend).toBe('postgres');
    expect(postgresQuota.quotaPath).toBeUndefined();
    expect(postgresQuota.quotaPostgres).toEqual({
      databaseUrl: 'postgresql://user:pass@database.example/workflow',
    });
    expect(
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_QUOTA_REFILL_PER_SECOND: '1e-06',
      }).quotaRefillPerSecond,
    ).toBe(0.000001);
    const governedStateRoot = join(directory, 'governed-state-parse');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF: 'mcp-client-1',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:governed');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF: 'another-principal',
        OPENSLACK_MCP_GOVERNED_STATE_ROOT: governedStateRoot,
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:governed');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF: 'mcp-client-1',
        OPENSLACK_MCP_GOVERNED_STATE_ROOT: 'relative/state',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:OPENSLACK_MCP_GOVERNED_STATE_ROOT');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_AUTHORING_ENABLED: '1',
        OPENSLACK_MCP_DATABASE_URL: 'postgresql://user:pass@database.example/workflow',
        OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF: 'mcp-client-1',
        OPENSLACK_MCP_GOVERNED_STATE_ROOT: governedStateRoot,
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:governed');
    expect(
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF: 'mcp-client-1',
        OPENSLACK_MCP_GOVERNED_STATE_ROOT: governedStateRoot,
      }).governed,
    ).toEqual({ principalRef: 'mcp-client-1', stateRoot: governedStateRoot, provider: 'webhook' });
    const governedEnvironment = {
      ...env,
      OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF: 'mcp-client-1',
      OPENSLACK_MCP_GOVERNED_STATE_ROOT: governedStateRoot,
    };
    const humanFingerprint = new X509Certificate(readFileSync(humanCert)).fingerprint256;
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_HUMAN_PRINCIPAL_ID: 'human-reviewer-1',
        OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256: humanFingerprint,
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:humanAttestation');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...governedEnvironment,
        OPENSLACK_MCP_HUMAN_PRINCIPAL_ID: 'mcp-client-1',
        OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256: humanFingerprint,
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:humanAttestation');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...governedEnvironment,
        OPENSLACK_MCP_HUMAN_PRINCIPAL_ID: 'human-reviewer-1',
        OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256: new X509Certificate(readFileSync(clientCert))
          .fingerprint256,
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:humanAttestation');
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...governedEnvironment,
        OPENSLACK_MCP_HUMAN_PRINCIPAL_ID: 'human-reviewer-1',
        OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256: 'bad',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:humanAttestation');
    expect(
      parseOpenSlackMcpHttpServiceEnvironment({
        ...governedEnvironment,
        OPENSLACK_MCP_HUMAN_PRINCIPAL_ID: 'human-reviewer-1',
        OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256: humanFingerprint,
      }).governed?.human,
    ).toEqual({
      principalId: 'human-reviewer-1',
      certificateSha256: humanFingerprint.toLowerCase().replaceAll(':', ''),
    });
    expect(
      parseOpenSlackMcpHttpServiceEnvironment({
        ...governedEnvironment,
        OPENSLACK_MCP_HUMAN_PRINCIPAL_ID: 'human-reviewer-1',
        OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256: humanFingerprint,
        OPENSLACK_MCP_HUMAN_APPROVAL_TIMEOUT_MS: '123456',
      }).workflowApprovalTimeoutMs,
    ).toBe(123_456);
    expect(() =>
      parseOpenSlackMcpHttpServiceEnvironment({
        ...env,
        OPENSLACK_MCP_HUMAN_APPROVAL_TIMEOUT_MS: '123456',
      }),
    ).toThrow('MCP_HTTP_SERVICE_CONFIG_INVALID:humanAttestation');
    expect(formatMcpHttpOrigin({ address: '::1', family: 'IPv6', port: 8443 })).toBe(
      'https://[::1]:8443',
    );
    expect(formatMcpHttpOrigin({ address: '127.0.0.1', family: 'IPv4', port: 8443 })).toBe(
      'https://127.0.0.1:8443',
    );
  });

  it('serves real mTLS initialize/tools-list with persistent audit and shared quota', async () => {
    const env = baseEnvironment(await freePort(), 'integration');
    const service: OpenSlackMcpHttpService = await startOpenSlackMcpHttpServiceFromEnvironment(env);
    try {
      const initialized = await postMcp(
        service.port,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'service-test', version: '1.0.0' },
          },
        },
        '/mcp?access_token=must-not-enter-audit',
      );
      expect(initialized.status).toBe(200);
      expect(
        (initialized.body as { result?: { serverInfo?: { name?: string } } }).result?.serverInfo
          ?.name,
      ).toBe('openslack-mcp');
      const listed = await postMcp(service.port, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      });
      expect(listed.status).toBe(200);
      const tools =
        (listed.body as { result?: { tools?: Array<{ name?: string }> } }).result?.tools ?? [];
      expect(tools.some((tool) => tool.name === 'openslack_list_work_items')).toBe(true);
      await service.close();
      await service.close();
      const audit = readFileSync(String(env.OPENSLACK_MCP_AUDIT_FILE), 'utf8');
      expect(audit).not.toContain('must-not-enter-audit');
      const events = audit
        .trimEnd()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as { outcome: string; path: string; principal?: { subject: string } },
        );
      expect(
        events.some(
          (event) =>
            event.outcome === 'completed' &&
            event.path === '/mcp' &&
            event.principal?.subject === 'mcp-client-1',
        ),
      ).toBe(true);
    } finally {
      await service.close().catch(() => undefined);
    }
  }, 30_000);

  it('serves the production agent-bound governed mutation catalog over mTLS', async () => {
    const fixture = createGovernedWorkspace();
    const extraPolicy = {
      ...Object.fromEntries(OPENSLACK_READ_TOOL_NAMES.map((name) => [name, ['workflow:read']])),
      ...Object.fromEntries(
        OPENSLACK_GOVERNED_MUTATION_TOOL_NAMES.map((name) => [name, ['workflow:write']]),
      ),
    };
    const env = baseEnvironment(await freePort(), 'governed', extraPolicy);
    Object.assign(env, {
      OPENSLACK_MCP_WORKSPACE_ROOT: fixture.workspaceRoot,
      OPENSLACK_MCP_WORKSPACE_ID: fixture.workspaceId,
      OPENSLACK_MCP_SUBJECT: fixture.principalRef,
      OPENSLACK_MCP_SCOPES: 'workflow:read,workflow:write',
      OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF: fixture.principalRef,
      OPENSLACK_MCP_GOVERNED_STATE_ROOT: fixture.stateRoot,
    });
    const service = await startOpenSlackMcpHttpServiceFromEnvironment(env);
    try {
      const listed = await postMcp(service.port, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      expect(listed.status).toBe(200);
      const tools =
        (listed.body as { result?: { tools?: Array<{ name?: string }> } }).result?.tools ?? [];
      expect(tools.map((tool) => tool.name)).toEqual([
        ...OPENSLACK_READ_TOOL_NAMES,
        ...OPENSLACK_GOVERNED_MUTATION_TOOL_NAMES,
      ]);
      expect(existsSync(join(fixture.workspaceRoot, '.openslack.local', 'operator'))).toBe(false);
      expect(existsSync(join(fixture.stateRoot, '.openslack.local', 'operator'))).toBe(true);
      expect(
        existsSync(
          join(fixture.workspaceRoot, '.openslack.local', 'collaboration', 'events.jsonl'),
        ),
      ).toBe(false);
      expect(
        existsSync(join(fixture.stateRoot, '.openslack.local', 'collaboration', 'events.jsonl')),
      ).toBe(true);
      expect(
        existsSync(join(fixture.workspaceRoot, '.openslack.local', 'scenario-instances')),
      ).toBe(false);
      expect(existsSync(join(fixture.stateRoot, '.openslack.local', 'scenario-instances'))).toBe(
        true,
      );
      const preview = await postMcp(service.port, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'openslack_preview_scenario',
          arguments: { scenarioId: 'software-delivery', input: {} },
        },
      });
      expect(preview.status).toBe(200);
      const structured = (
        preview.body as {
          result?: {
            structuredContent?: {
              status?: string;
              authority?: { mode?: string };
              planId?: string;
            };
          };
        }
      ).result?.structuredContent;
      expect(structured).toMatchObject({
        status: 'needs_confirmation',
        authority: { mode: 'governed_mutation' },
      });
      expect(structured?.planId).toBeTruthy();
      const callRead = async (name: string, args: Record<string, unknown>, id: number) => {
        const response = await postMcp(service.port, {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        });
        expect(response.status).toBe(200);
        return (
          response.body as {
            result?: { structuredContent?: { data?: Record<string, unknown> } };
          }
        ).result?.structuredContent?.data;
      };
      const pending = await callRead('openslack_list_pending_approvals', { limit: 10 }, 3);
      expect(JSON.stringify(pending)).toContain(structured!.planId!);
      const activity = await callRead('openslack_get_activity', { sinceHours: 1, limit: 20 }, 4);
      expect(JSON.stringify(activity)).toContain(structured!.planId!);
      const overview = await callRead(
        'openslack_get_executive_overview',
        { sinceHours: 1, limit: 10 },
        5,
      );
      expect(JSON.stringify(overview)).toContain(structured!.planId!);
    } finally {
      await service.close().catch(() => undefined);
    }
  }, 30_000);

  it('serves independent remote human-attested workflow decisions over a separate mTLS identity', async () => {
    const fixture = createGovernedWorkspace();
    const extraPolicy = {
      ...Object.fromEntries(
        OPENSLACK_GOVERNED_MUTATION_TOOL_NAMES.map((name) => [name, ['workflow:write']]),
      ),
      ...Object.fromEntries(
        OPENSLACK_WORKFLOW_APPROVAL_TOOL_NAMES.map((name) => [name, ['workflow:write']]),
      ),
    };
    const env = baseEnvironment(await freePort(), 'human-attested', extraPolicy);
    Object.assign(env, {
      OPENSLACK_MCP_WORKSPACE_ROOT: fixture.workspaceRoot,
      OPENSLACK_MCP_WORKSPACE_ID: fixture.workspaceId,
      OPENSLACK_MCP_SUBJECT: fixture.principalRef,
      OPENSLACK_MCP_SCOPES: 'workflow:read,workflow:write',
      OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF: fixture.principalRef,
      OPENSLACK_MCP_GOVERNED_STATE_ROOT: fixture.stateRoot,
      OPENSLACK_MCP_HUMAN_PRINCIPAL_ID: 'human-reviewer-1',
      OPENSLACK_MCP_HUMAN_CLIENT_CERTIFICATE_SHA256: new X509Certificate(readFileSync(humanCert))
        .fingerprint256,
    });
    const service = await startOpenSlackMcpHttpServiceFromEnvironment(env);
    try {
      const listed = await postMcp(service.port, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      expect(listed.status).toBe(200);
      const tools =
        (listed.body as { result?: { tools?: Array<{ name?: string }> } }).result?.tools ?? [];
      expect(tools.map((tool) => tool.name)).toEqual([
        ...OPENSLACK_READ_TOOL_NAMES,
        ...OPENSLACK_GOVERNED_MUTATION_TOOL_NAMES,
        ...OPENSLACK_WORKFLOW_APPROVAL_TOOL_NAMES,
      ]);

      const now = Date.now();
      const authority = createWorkflowEffectDecisionAuthority({
        workspaceId: fixture.workspaceId,
        humanPrincipalIds: ['human-reviewer-1'],
        capabilities: ['workflow.effect.decide'],
        maxBindingTtlMs: 60_000,
      });
      const store = new LocalWorkflowEffectApprovalStore(
        join(fixture.stateRoot, '.openslack.local', 'workflows', 'effect-approvals'),
        authority,
      );
      const expiresAt = new Date(now + 120_000).toISOString();
      const pending = await store.createPending({
        runId: 'run-remote-approval-1',
        approvalId: 'approval-remote-1',
        correlationId: 'corr.remote.approval.1',
        workflowId: 'workflow.remote.approval',
        workflowVersion: '1.0.0',
        workflowHash: 'a'.repeat(64),
        inputHash: 'b'.repeat(64),
        effectId: `workflow-effect:sha256:${'c'.repeat(64)}`,
        effectHash: 'c'.repeat(64),
        requiredCapability: 'workflow.effect.decide',
        createdAt: new Date(now - 1_000).toISOString(),
        expiresAt,
      });
      expect(pending.status).toBe('pending');

      const reason = 'Reviewed the exact remote effect';
      const approvalCall = postMcp(service.port, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'openslack_decide_workflow_approval',
          arguments: {
            runId: 'run-remote-approval-1',
            approvalId: 'approval-remote-1',
            decision: 'approved',
            reason,
          },
        },
      });

      let challenge:
        | {
            challengeId: string;
            expectedConfirmation: string;
            workspaceId: string;
            humanPrincipalId: string;
            runId: string;
            approvalId: string;
            decision: string;
            reason: string;
            reasonHash: string;
            requiredCapability: string;
            correlationId: string;
            approvalExpiresAt: string;
          }
        | undefined;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const listedChallenges = await humanRequest(service.port, 'GET', '/human-attestations');
        expect(listedChallenges.status).toBe(200);
        const challenges =
          (listedChallenges.body as { challenges?: (typeof challenge)[] }).challenges ?? [];
        if (challenges.length > 0) {
          challenge = challenges[0];
          break;
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      }
      expect(challenge).toBeDefined();
      expect(challenge).toMatchObject({
        expectedConfirmation: 'APPROVE',
        workspaceId: fixture.workspaceId,
        humanPrincipalId: 'human-reviewer-1',
        runId: 'run-remote-approval-1',
        approvalId: 'approval-remote-1',
        decision: 'approved',
        reason,
        reasonHash: createHash('sha256').update(reason, 'utf8').digest('hex'),
        requiredCapability: 'workflow.effect.decide',
        correlationId: 'corr.remote.approval.1',
        approvalExpiresAt: expiresAt,
      });

      const agentAttempt = await humanRequest(
        service.port,
        'POST',
        `/human-attestations/${challenge!.challengeId}`,
        { confirmation: 'APPROVE' },
        true,
      );
      expect(agentAttempt.status).toBe(401);
      expect(agentAttempt.body).toEqual({ error: 'MCP_HTTP_HUMAN_UNAUTHENTICATED' });

      const mismatch = await humanRequest(
        service.port,
        'POST',
        `/human-attestations/${challenge!.challengeId}`,
        { confirmation: 'REJECT' },
      );
      expect(mismatch.status).toBe(409);
      expect(mismatch.body).toEqual({
        error: 'MCP_HTTP_REMOTE_HUMAN_ATTESTATION_CONFIRMATION_MISMATCH',
      });

      const attested = await humanRequest(
        service.port,
        'POST',
        `/human-attestations/${challenge!.challengeId}`,
        { confirmation: 'APPROVE' },
      );
      expect(attested.status).toBe(200);
      expect(attested.body).toMatchObject({
        status: 'attested',
        challengeId: challenge!.challengeId,
        runId: 'run-remote-approval-1',
        approvalId: 'approval-remote-1',
        decision: 'approved',
      });

      const approval = await approvalCall;
      expect(approval.status).toBe(200);
      const structured = (
        approval.body as {
          result?: {
            structuredContent?: {
              status?: string;
              data?: {
                status?: string;
                revision?: number;
                decision?: { principalId?: string; capability?: string };
                auditProjection?: string;
              };
            };
          };
        }
      ).result?.structuredContent;
      expect(structured).toMatchObject({
        status: 'completed',
        data: {
          status: 'approved',
          revision: 2,
          decision: {
            principalId: 'human-reviewer-1',
            capability: 'workflow.effect.decide',
          },
          auditProjection: 'recorded',
        },
      });
      const decided = await store.read('run-remote-approval-1', 'approval-remote-1');
      expect(decided).toMatchObject({
        status: 'approved',
        revision: 2,
        decision: { principalId: 'human-reviewer-1' },
      });
      const after = await humanRequest(service.port, 'GET', '/human-attestations');
      expect(after.body).toEqual({ challenges: [] });
    } finally {
      await service.close().catch(() => undefined);
    }
  }, 30_000);

  it('fails closed when governed composition cannot be bound to the workspace principal', async () => {
    const env = baseEnvironment(await freePort(), 'governed-unavailable', {});
    Object.assign(env, {
      OPENSLACK_MCP_SUBJECT: 'mcp-client-1',
      OPENSLACK_MCP_GOVERNED_PRINCIPAL_REF: 'mcp-client-1',
      OPENSLACK_MCP_GOVERNED_STATE_ROOT: join(
        realpathSync(directory),
        `missing-governed-state-${randomUUID()}`,
      ),
    });
    await expect(startOpenSlackMcpHttpServiceFromEnvironment(env)).rejects.toThrow(
      'MCP_HTTP_SERVICE_GOVERNED_UNAVAILABLE',
    );
  }, 30_000);

  it('runs the packaged executable, emits a ready record and exits cleanly on SIGTERM', async () => {
    const env = { ...process.env, ...baseEnvironment(await freePort(), 'executable') };
    const child: ChildProcess = spawn(process.execPath, ['apps/mcp/dist/http-main.js'], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    try {
      // Under full-repository parallel CI this process may contend for CPU before Node starts.
      const deadline = Date.now() + 20_000;
      while (!stderr.includes('openslack_mcp_http_started') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(stderr).toContain('openslack_mcp_http_started');
      expect(stderr).not.toContain('must-not');
      expect(child.exitCode).toBeNull();
      child.kill('SIGTERM');
      const [code, signal] = (await once(child, 'exit')) as [number | null, NodeJS.Signals | null];
      expect({ code, signal }).toEqual({ code: 0, signal: null });
      expect(stdout).toBe('');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 30_000);

  it('requires an OIDC assertion matching the mTLS principal when OIDC is configured', async () => {
    const issuer = 'https://oidc.example';
    const audience = 'openslack-mcp';
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicJwk = {
      ...publicKey.export({ format: 'jwk' }),
      kid: 'service-rsa-1',
      alg: 'RS256',
      use: 'sig',
    };
    const nowSeconds = Math.floor(Date.now() / 1000);
    const token = (subject: string): string => {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const input = `${encode({ alg: 'RS256', kid: 'service-rsa-1', typ: 'JWT' })}.${encode({
        iss: issuer,
        aud: audience,
        sub: subject,
        tenant_id: 'tenant-test',
        workspace_id: 'workspace-test',
        scope: 'workflow:read',
        iat: nowSeconds,
        nbf: nowSeconds,
        exp: nowSeconds + 300,
      })}`;
      return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
    };
    let issuerRequests = 0;
    const fetchOidc = async (input: string): Promise<Response> => {
      issuerRequests += 1;
      if (input === `${issuer}/.well-known/openid-configuration`) {
        return new Response(JSON.stringify({ issuer, jwks_uri: `${issuer}/keys` }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (input === `${issuer}/keys`) {
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('missing', { status: 404 });
    };
    const env = {
      ...baseEnvironment(await freePort(), 'oidc'),
      OPENSLACK_MCP_OIDC_ISSUER: issuer,
      OPENSLACK_MCP_OIDC_AUDIENCE: audience,
    };
    const service = await startOpenSlackMcpHttpServiceFromEnvironment(env, { fetchOidc });
    try {
      const initialize = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'dual-auth-test', version: '1.0.0' },
        },
      };
      expect((await postMcp(service.port, initialize)).status).toBe(401);
      expect(
        (await postMcp(service.port, initialize, '/mcp', token('another-subject'))).status,
      ).toBe(401);
      expect((await postMcp(service.port, initialize, '/mcp', token('mcp-client-1'))).status).toBe(
        200,
      );
      expect(issuerRequests).toBe(2);
      await service.close();
      const events = readFileSync(
        String((env as NodeJS.ProcessEnv).OPENSLACK_MCP_AUDIT_FILE),
        'utf8',
      )
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as { outcome: string; principal?: { subject: string } });
      expect(events.filter((event) => event.outcome === 'unauthenticated')).toHaveLength(2);
      expect(
        events.some(
          (event) => event.outcome === 'completed' && event.principal?.subject === 'mcp-client-1',
        ),
      ).toBe(true);
    } finally {
      await service.close().catch(() => undefined);
    }
  }, 30_000);

  it.skipIf(process.env.OPENSLACK_TEST_POSTGRES_URL === undefined)(
    'persists MCP workflow-authoring drafts through PostgreSQL repository',
    async () => {
      const workflowId = `mcp-authoring-${randomUUID().slice(0, 8)}`;
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'openslack-mcp-authoring-workspace-'));
      const scratchDir = join(tmpdir(), `openslack-mcp-authoring-scratch-${randomUUID()}`);
      writeFileSync(join(workspaceRoot, 'sample.txt'), 'remote dry-run through PostgreSQL\n');
      const env = {
        ...baseEnvironment(await freePort(), 'authoring', {
          openslack_create_workflow_draft: ['openslack.workflow_authoring_store'],
          openslack_get_workflow_draft: ['openslack.workflow_authoring_store'],
          openslack_update_workflow_draft: ['openslack.workflow_authoring_store'],
          openslack_validate_workflow_draft: ['openslack.workflow_authoring_store'],
          openslack_preview_workflow_draft: ['openslack.workflow_authoring_store'],
          openslack_dry_run_workflow_draft: ['openslack.workflow_authoring_store'],
          openslack_publish_workflow_draft: ['openslack.workflow_authoring_store'],
        }),
        OPENSLACK_MCP_SCOPES: 'workflow:read,openslack.workflow_authoring_store',
        OPENSLACK_MCP_QUOTA_CAPACITY: '20',
        OPENSLACK_MCP_AUTHORING_ENABLED: '1',
        OPENSLACK_MCP_AUTHORING_SCRATCH_DIR: scratchDir,
        OPENSLACK_MCP_WORKSPACE_ROOT: workspaceRoot,
        OPENSLACK_MCP_DATABASE_URL: process.env.OPENSLACK_TEST_POSTGRES_URL,
      };
      const service = await startOpenSlackMcpHttpServiceFromEnvironment(env);
      try {
        const initialized = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'authoring-postgres-test', version: '1.0.0' },
          },
        });
        expect(initialized.status).toBe(200);
        const created = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'openslack_create_workflow_draft',
            arguments: { prompt: 'read one file from PostgreSQL authoring' },
          },
        });
        expect(created.status).toBe(200);
        const serialized = JSON.stringify(created.body);
        const draftId = /draft-[0-9a-f-]{8,64}/u.exec(serialized)?.[0];
        expect(draftId).toBeDefined();
        const fetched = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'openslack_get_workflow_draft', arguments: { draftId } },
        });
        expect(fetched.status).toBe(200);
        const fetchedText = JSON.stringify(fetched.body);
        expect(fetchedText).toContain(draftId);
        expect(fetchedText).toContain('"revision":1');
        expect(fetchedText).not.toContain('WORKFLOW_DRAFT_NOT_FOUND');
        const updated = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'openslack_update_workflow_draft',
            arguments: {
              draftId,
              expectedRevision: 1,
              spec: authoringSpec(workflowId),
              prompt: 'updated through PostgreSQL authoring',
            },
          },
        });
        expect(updated.status).toBe(200);
        expect(JSON.stringify(updated.body)).toContain('"revision":2');
        const reread = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'openslack_get_workflow_draft', arguments: { draftId } },
        });
        expect(reread.status).toBe(200);
        const rereadText = JSON.stringify(reread.body);
        expect(rereadText).toContain('"revision":2');
        expect(rereadText).toContain('updated through PostgreSQL authoring');
        const stale = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'openslack_update_workflow_draft',
            arguments: {
              draftId,
              expectedRevision: 1,
              spec: authoringSpec(workflowId),
            },
          },
        });
        expect(stale.status).toBe(200);
        const staleText = JSON.stringify(stale.body);
        expect(staleText).toContain('"isError":true');
        expect(staleText).toContain('"status":"failed"');
        const afterStale = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'openslack_get_workflow_draft', arguments: { draftId } },
        });
        expect(JSON.stringify(afterStale.body)).toContain('"revision":2');
        const validated = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'openslack_validate_workflow_draft', arguments: { draftId } },
        });
        expect(validated.status).toBe(200);
        const validatedText = JSON.stringify(validated.body);
        expect(validatedText).toContain('"ok":true');
        expect(validatedText).toContain('definitionLockDigest');
        const previewed = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'openslack_preview_workflow_draft', arguments: { draftId } },
        });
        expect(previewed.status).toBe(200);
        const previewedText = JSON.stringify(previewed.body);
        expect(previewedText).toContain('"status":"preview"');
        expect(previewedText).toContain('"preview":true');
        const dryRun = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'openslack_dry_run_workflow_draft', arguments: { draftId } },
        });
        expect(dryRun.status).toBe(200);
        const dryRunText = JSON.stringify(dryRun.body);
        expect(dryRunText).toContain('"status":"completed"');
        expect(dryRunText).toContain('remote dry-run through PostgreSQL');
        const published = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'openslack_publish_workflow_draft',
            arguments: { draftId, expectedRevision: 2 },
          },
        });
        expect(published.status).toBe(200);
        const publishedText = JSON.stringify(published.body);
        expect(publishedText).toContain('"storage":"postgres"');
        expect(publishedText).toContain(`"workflowId":"${workflowId}"`);
        expect(publishedText).toContain(
          `workflow-artifact://published/${workflowId}/0.1.0/spec.json`,
        );
        expect(publishedText).toContain('"approvalRequired":true');
        expect(publishedText).toContain('"approvalKind":"workflow_trust"');
        const admin = new Pool({ connectionString: env.OPENSLACK_MCP_DATABASE_URL, max: 1 });
        const scopeId = `authoring-${createHash('sha256')
          .update('tenant-test\u0000workspace-test')
          .digest('hex')
          .slice(0, 32)}`;
        try {
          const stored = await admin.query<{
            readonly workflow_id: string;
            readonly version: string;
            readonly spec_bytes: number;
            readonly module_bytes: number;
          }>(
            `SELECT workflow_id, version, octet_length(spec_content) AS spec_bytes,
                    octet_length(module_content) AS module_bytes
             FROM workflow_authoring_published_definitions
             WHERE scope_id = $1 AND workflow_id = $2`,
            [scopeId, workflowId],
          );
          expect(stored.rows).toHaveLength(1);
          expect(stored.rows[0]).toMatchObject({
            workflow_id: workflowId,
            version: '0.1.0',
          });
          expect(stored.rows[0]!.spec_bytes).toBeGreaterThan(100);
          expect(stored.rows[0]!.module_bytes).toBeGreaterThan(100);
        } finally {
          await admin.query(
            `DELETE FROM workflow_authoring_published_definitions
             WHERE scope_id = $1 AND workflow_id = $2`,
            [scopeId, workflowId],
          );
          await admin.end();
        }
        expect(readdirSync(workspaceRoot)).toEqual(['sample.txt']);
        expect(readdirSync(scratchDir)).toEqual([]);
      } finally {
        await service.close().catch(() => undefined);
        rmSync(workspaceRoot, { recursive: true, force: true });
        rmSync(scratchDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(process.env.OPENSLACK_TEST_POSTGRES_URL === undefined)(
    'shares PostgreSQL quota across service instances and enforces capacity',
    async () => {
      const suffix = randomUUID().slice(0, 8);
      const tenantId = `quota-service-${suffix}`;
      const databaseUrl = process.env.OPENSLACK_TEST_POSTGRES_URL ?? '';
      const base = baseEnvironment(await freePort(), `pg-quota-${suffix}`);
      const { OPENSLACK_MCP_QUOTA_FILE: _quotaFile, ...withoutQuotaFile } = base;
      const env: NodeJS.ProcessEnv = {
        ...withoutQuotaFile,
        OPENSLACK_MCP_TENANT_ID: tenantId,
        OPENSLACK_MCP_QUOTA_BACKEND: 'postgres',
        OPENSLACK_MCP_DATABASE_URL: databaseUrl,
        OPENSLACK_MCP_QUOTA_CAPACITY: '2',
        OPENSLACK_MCP_QUOTA_REFILL_PER_SECOND: '0.000001',
      };
      const admin = new Pool({ connectionString: databaseUrl, max: 1 });
      let service: OpenSlackMcpHttpService | undefined;
      try {
        service = await startOpenSlackMcpHttpServiceFromEnvironment(env);
        const initialized = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'quota-postgres-test', version: '1.0.0' },
          },
        });
        expect(initialized.status).toBe(200);
        const listed = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        });
        expect(listed.status).toBe(200);
        const limited = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/list',
          params: {},
        });
        expect(limited.status).toBe(429);
        const stored = await admin.query<{ readonly tokens: number; readonly updated_at: string }>(
          `SELECT tokens, updated_at::text AS updated_at
           FROM mcp_http_postgres_quota_buckets
           WHERE tenant_id = $1 AND workspace_id = $2 AND subject = $3`,
          [tenantId, 'workspace-test', 'mcp-client-1'],
        );
        expect(stored.rows).toHaveLength(1);
        expect(stored.rows[0]!.tokens).toBeGreaterThanOrEqual(0);
        expect(stored.rows[0]!.tokens).toBeLessThan(1);
        expect(Number(stored.rows[0]!.updated_at)).toBeGreaterThan(0);
        await service.close();
        service = await startOpenSlackMcpHttpServiceFromEnvironment(env);
        const afterRestart = await postMcp(service.port, {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/list',
          params: {},
        });
        expect(afterRestart.status).toBe(429);
      } finally {
        await service?.close().catch(() => undefined);
        await admin
          .query(
            `DELETE FROM mcp_http_postgres_quota_buckets
             WHERE tenant_id = $1 AND workspace_id = $2 AND subject = $3`,
            [tenantId, 'workspace-test', 'mcp-client-1'],
          )
          .catch(() => undefined);
        await admin.end().catch(() => undefined);
      }
    },
    30_000,
  );
});
