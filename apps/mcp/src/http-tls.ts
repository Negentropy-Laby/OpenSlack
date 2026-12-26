import { constants as fsConstants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createServer, type Server as HttpsServer } from 'node:https';
import { dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import { createOpenSlackMcpHttpHandler, type OpenSlackMcpHttpHostOptions } from './http-host.js';

const MAX_PEM_BYTES = 1024 * 1024;

export interface OpenSlackMcpHttpTlsFiles {
  readonly keyPath: string;
  readonly certPath: string;
  readonly caPath: string;
}

export interface CreateOpenSlackMcpHttpsServerOptions extends OpenSlackMcpHttpHostOptions {
  readonly tls: OpenSlackMcpHttpTlsFiles;
  /** Grace period for active HTTPS requests before sockets are force-closed. */
  readonly shutdownTimeoutMs?: number;
}

async function readPem(
  input: string,
  kind: 'private-key' | 'certificate',
  privateKey: boolean,
): Promise<string> {
  if (
    typeof input !== 'string' ||
    !isAbsolute(input) ||
    normalize(input) !== input ||
    input.includes('\0')
  ) {
    throw new Error('MCP_HTTP_TLS_CONFIG_INVALID');
  }
  const path = resolve(input);
  let handle;
  try {
    // Kubernetes Secret/ConfigMap projections are in-volume symlinks to
    // immutable timestamped data directories. Resolve first, then require the
    // final target to remain directly beneath the resolved parent directory.
    const parent = await realpath(dirname(path));
    const resolved = await realpath(path);
    const contained = relative(parent, resolved);
    if (
      contained === '' ||
      contained === '..' ||
      contained.startsWith(`..${sep}`) ||
      isAbsolute(contained)
    ) {
      throw new Error('MCP_HTTP_TLS_CONFIG_INVALID');
    }
    handle = await open(resolved, fsConstants.O_RDONLY | constantsNoFollow());
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > MAX_PEM_BYTES) {
      throw new Error('MCP_HTTP_TLS_CONFIG_INVALID');
    }
    if (privateKey) {
      const mode = stat.mode & 0o777;
      const effectiveUser = process.geteuid?.() ?? -1;
      const effectiveGroup = process.getegid?.() ?? -1;
      const ownerReadable = (mode & 0o400) !== 0 && stat.uid === effectiveUser;
      const groupReadable = (mode & 0o040) !== 0 && stat.gid === effectiveGroup;
      if (
        (mode & 0o007) !== 0 ||
        (mode & 0o030) !== 0 ||
        (mode & 0o100) !== 0 ||
        (!ownerReadable && !groupReadable)
      ) {
        throw new Error('MCP_HTTP_TLS_CONFIG_INVALID');
      }
    }
    const text = await handle.readFile({ encoding: 'utf8' });
    if (text.includes('ENCRYPTED PRIVATE KEY')) throw new Error('MCP_HTTP_TLS_CONFIG_INVALID');
    const marker =
      kind === 'private-key'
        ? /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u
        : /-----BEGIN CERTIFICATE-----/u;
    if (!marker.test(text)) throw new Error('MCP_HTTP_TLS_CONFIG_INVALID');
    return text;
  } catch (error) {
    if (error instanceof Error && error.message === 'MCP_HTTP_TLS_CONFIG_INVALID') throw error;
    throw new Error('MCP_HTTP_TLS_CONFIG_INVALID');
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function constantsNoFollow(): number {
  return process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
}

/**
 * Creates the statically authenticated MCP HTTPS endpoint. Client certificates
 * are mandatory and chain-verified against the supplied CA before the injected
 * authorizer maps their fingerprint to a server-side principal.
 */
export async function createOpenSlackMcpHttpsServer(
  options: CreateOpenSlackMcpHttpsServerOptions,
): Promise<{ readonly server: HttpsServer; close(): Promise<void> }> {
  if (typeof options !== 'object' || options === null || typeof options.authorize !== 'function') {
    throw new Error('MCP_HTTP_TLS_CONFIG_INVALID');
  }
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;
  if (
    !Number.isInteger(shutdownTimeoutMs) ||
    shutdownTimeoutMs < 100 ||
    shutdownTimeoutMs > 60_000
  ) {
    throw new Error('MCP_HTTP_TLS_CONFIG_INVALID');
  }
  const key = await readPem(options.tls.keyPath, 'private-key', true);
  const cert = await readPem(options.tls.certPath, 'certificate', false);
  const ca = await readPem(options.tls.caPath, 'certificate', false);
  const handler = createOpenSlackMcpHttpHandler(options);
  const server = createServer(
    {
      key,
      cert,
      ca,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    },
    (request, response) => {
      void handler(request, response).catch(() => {
        if (!response.headersSent) {
          response.writeHead(503, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          response.end(JSON.stringify({ error: 'MCP_HTTP_UNAVAILABLE' }));
        } else if (!response.destroyed) {
          response.destroy();
        }
      });
    },
  );
  let closeTask: Promise<void> | undefined;
  return {
    server,
    close(): Promise<void> {
      closeTask ??= new Promise((resolveClose, reject) => {
        if (!server.listening) {
          resolveClose();
          return;
        }
        const forceTimer = setTimeout(() => {
          server.closeAllConnections();
        }, shutdownTimeoutMs);
        forceTimer.unref?.();
        server.close((error) => {
          clearTimeout(forceTimer);
          if (error) reject(error);
          else resolveClose();
        });
        server.closeIdleConnections();
      });
      return closeTask;
    },
  };
}
