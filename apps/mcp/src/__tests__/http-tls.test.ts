import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMtlsMcpHttpAuthorizer } from '../http-auth.js';
import type { OpenSlackMcpHttpAuditEvent, OpenSlackMcpHttpPrincipal } from '../http-host.js';
import { createOpenSlackMcpHttpsServer } from '../http-tls.js';

type HttpsOutcome = { readonly status: number; readonly body: string } | { readonly error: Error };

let directory = '';
let caCert = '';
let caKey = '';
let serverCert = '';
let serverKey = '';
let clientCert = '';
let clientKey = '';
let untrustedClientCert = '';
let untrustedClientKey = '';

function openssl(args: readonly string[]): void {
  const result = spawnSync('openssl', args, { cwd: directory, encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error(`openssl ${args[0]} failed: ${result.stderr ?? result.error?.message ?? ''}`);
  }
}

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'openslack-mcp-mtls-'));
  caCert = join(directory, 'ca.crt');
  caKey = join(directory, 'ca.key');
  serverCert = join(directory, 'server.crt');
  serverKey = join(directory, 'server.key');
  clientCert = join(directory, 'client.crt');
  clientKey = join(directory, 'client.key');
  untrustedClientCert = join(directory, 'untrusted.crt');
  untrustedClientKey = join(directory, 'untrusted.key');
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
    '/CN=OpenSlack Test CA',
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
  for (const [prefix, cn] of [
    ['client', 'client-1'],
    ['untrusted', 'untrusted-client'],
  ]) {
    openssl([
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(directory, `${prefix}.key`),
      '-out',
      join(directory, `${prefix}.csr`),
      '-subj',
      `/CN=${cn}`,
    ]);
    writeFileSync(
      join(directory, `${prefix}.ext`),
      'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n',
    );
    openssl([
      'x509',
      '-req',
      '-sha256',
      '-in',
      join(directory, `${prefix}.csr`),
      '-CA',
      caCert,
      '-CAkey',
      caKey,
      '-CAcreateserial',
      '-out',
      join(directory, `${prefix}.crt`),
      '-days',
      '1',
      '-extfile',
      join(directory, `${prefix}.ext`),
    ]);
  }
  chmodSync(serverKey, 0o600);
  chmodSync(clientKey, 0o600);
  chmodSync(untrustedClientKey, 0o600);
}, 30_000);

afterAll(() => {
  if (directory !== '') rmSync(directory, { recursive: true, force: true });
});

async function listen(
  host: Awaited<ReturnType<typeof createOpenSlackMcpHttpsServer>>,
): Promise<number> {
  await new Promise<void>((resolve) => host.server.listen(0, '127.0.0.1', resolve));
  const address = host.server.address();
  if (address === null || typeof address === 'string') throw new Error('missing address');
  return address.port;
}

function requestHttps(
  port: number,
  client?: { readonly cert: string; readonly key: string },
): Promise<HttpsOutcome> {
  return new Promise((resolve) => {
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'GET',
        ca: readFileSync(caCert),
        rejectUnauthorized: true,
        ...(client === undefined
          ? {}
          : { cert: readFileSync(client.cert), key: readFileSync(client.key) }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    request.on('error', (error) => resolve({ error }));
    request.end();
  });
}

async function hostFor(
  clientCertificate: X509Certificate,
  events: OpenSlackMcpHttpAuditEvent[],
): Promise<Awaited<ReturnType<typeof createOpenSlackMcpHttpsServer>>> {
  const principal: OpenSlackMcpHttpPrincipal = {
    subject: 'x509-client-1',
    workspaceId: 'workspace-1',
    tenantId: 'tenant-1',
    scopes: ['workflow:read'],
  };
  return createOpenSlackMcpHttpsServer({
    tls: { keyPath: serverKey, certPath: serverCert, caPath: caCert },
    authorize: createMtlsMcpHttpAuthorizer([
      { certificateSha256: clientCertificate.fingerprint256, principal },
    ]),
    authorizeTool: () => true,
    createContext: async () => {
      throw new Error('not reached for GET');
    },
    audit: (event) => {
      events.push(event);
    },
  });
}

describe('MCP HTTPS server with mandatory chain-verified client certificates', () => {
  it('accepts a trusted client certificate and maps the TLS peer to the configured principal', async () => {
    const events: OpenSlackMcpHttpAuditEvent[] = [];
    const clientCertificate = new X509Certificate(readFileSync(clientCert));
    const host = await hostFor(clientCertificate, events);
    try {
      const port = await listen(host);
      const outcome = await requestHttps(port, { cert: clientCert, key: clientKey });
      expect('status' in outcome).toBe(true);
      if ('status' in outcome) {
        expect(outcome.status).toBe(405);
        expect(JSON.parse(outcome.body)).toEqual({ error: 'MCP_HTTP_METHOD_NOT_ALLOWED' });
      }
      expect(events).toMatchObject([
        {
          outcome: 'method_not_allowed',
          method: 'GET',
          path: '/mcp',
          principal: { subject: 'x509-client-1', workspaceId: 'workspace-1', tenantId: 'tenant-1' },
        },
      ]);
    } finally {
      await host.close();
    }
  });

  it('rejects missing client certificates, untrusted certificates and plaintext requests', async () => {
    const events: OpenSlackMcpHttpAuditEvent[] = [];
    const host = await hostFor(new X509Certificate(readFileSync(clientCert)), events);
    try {
      const port = await listen(host);
      const missing = await requestHttps(port);
      expect('error' in missing || (missing.status === 401 && events.length === 0)).toBe(true);
      const untrusted = await requestHttps(port, {
        cert: untrustedClientCert,
        key: untrustedClientKey,
      });
      expect('status' in untrusted && untrusted.status === 401).toBe(true);
      expect(events).toMatchObject([{ outcome: 'unauthenticated', method: 'GET', path: '/mcp' }]);
      expect(events[0]?.principal).toBeUndefined();
      const plain = await new Promise<Error | number>((resolve) => {
        const request = httpRequest(
          { host: '127.0.0.1', port, path: '/mcp', method: 'GET' },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        request.on('error', (error) => resolve(error));
        request.end();
      });
      expect(plain).toBeInstanceOf(Error);
      expect(events).toHaveLength(1);
    } finally {
      await host.close();
    }
  });

  it('bounds shutdown by force-closing requests that outlive the configured grace period', async () => {
    const events: OpenSlackMcpHttpAuditEvent[] = [];
    const clientCertificate = new X509Certificate(readFileSync(clientCert));
    let entered!: () => void;
    const requestEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const host = await createOpenSlackMcpHttpsServer({
      tls: { keyPath: serverKey, certPath: serverCert, caPath: caCert },
      shutdownTimeoutMs: 150,
      authorize: async () => {
        entered();
        return new Promise<OpenSlackMcpHttpPrincipal | undefined>(() => undefined);
      },
      authorizeTool: () => true,
      createContext: async () => {
        throw new Error('not reached');
      },
      audit: (event) => {
        events.push(event);
      },
    });
    try {
      const port = await listen(host);
      const pending = requestHttps(port, { cert: clientCert, key: clientKey });
      await requestEntered;
      const started = Date.now();
      await host.close();
      await host.close();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(100);
      expect(elapsed).toBeLessThan(2_000);
      const outcome = await pending;
      expect('error' in outcome || outcome.status === 0).toBe(true);
    } finally {
      await host.close();
    }
  });

  it('rejects loose private-key permissions and missing or malformed PEM files', async () => {
    chmodSync(serverKey, 0o644);
    try {
      await expect(hostFor(new X509Certificate(readFileSync(clientCert)), [])).rejects.toThrow(
        'MCP_HTTP_TLS_CONFIG_INVALID',
      );
    } finally {
      chmodSync(serverKey, 0o600);
    }
    const bad = join(directory, 'bad.pem');
    writeFileSync(bad, 'not a pem', { mode: 0o600 });
    await expect(
      createOpenSlackMcpHttpsServer({
        tls: { keyPath: bad, certPath: serverCert, caPath: caCert },
        authorize: async () => undefined,
        authorizeTool: () => true,
        createContext: async () => {
          throw new Error('unused');
        },
      }),
    ).rejects.toThrow('MCP_HTTP_TLS_CONFIG_INVALID');
    await expect(
      createOpenSlackMcpHttpsServer({
        tls: { keyPath: serverKey, certPath: serverCert, caPath: join(directory, 'missing.crt') },
        authorize: async () => undefined,
        authorizeTool: () => true,
        createContext: async () => {
          throw new Error('unused');
        },
      }),
    ).rejects.toThrow('MCP_HTTP_TLS_CONFIG_INVALID');
    await expect(
      createOpenSlackMcpHttpsServer({
        tls: { keyPath: serverKey, certPath: serverCert, caPath: caCert },
        shutdownTimeoutMs: 50,
        authorize: async () => undefined,
        authorizeTool: () => true,
        createContext: async () => {
          throw new Error('unused');
        },
      }),
    ).rejects.toThrow('MCP_HTTP_TLS_CONFIG_INVALID');
    const projectedKey = join(directory, 'projected.key');
    symlinkSync(serverKey, projectedKey);
    const projected = await createOpenSlackMcpHttpsServer({
      tls: { keyPath: projectedKey, certPath: serverCert, caPath: caCert },
      authorize: async () => undefined,
      authorizeTool: () => true,
      createContext: async () => {
        throw new Error('unused');
      },
    });
    await projected.close();
    const outside = mkdtempSync(join(tmpdir(), 'openslack-mcp-outside-key-'));
    try {
      const outsideKey = join(outside, 'key.pem');
      writeFileSync(outsideKey, readFileSync(serverKey), { mode: 0o600 });
      const escapingKey = join(directory, 'escaping.key');
      symlinkSync(outsideKey, escapingKey);
      await expect(
        createOpenSlackMcpHttpsServer({
          tls: { keyPath: escapingKey, certPath: serverCert, caPath: caCert },
          authorize: async () => undefined,
          authorizeTool: () => true,
          createContext: async () => {
            throw new Error('unused');
          },
        }),
      ).rejects.toThrow('MCP_HTTP_TLS_CONFIG_INVALID');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
