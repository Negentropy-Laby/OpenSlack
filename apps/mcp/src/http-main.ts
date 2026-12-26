#!/usr/bin/env node
import { startOpenSlackMcpHttpServiceFromEnvironment } from './http-service.js';

let service: Awaited<ReturnType<typeof startOpenSlackMcpHttpServiceFromEnvironment>>;
try {
  service = await startOpenSlackMcpHttpServiceFromEnvironment(process.env);
} catch (error) {
  process.stderr.write('OPENSLACK_MCP_HTTP_START_FAILED\n');
  if (error instanceof Error && /^MCP_HTTP_[A-Z0-9_]+(?::[A-Z0-9_]+)?$/u.test(error.message)) {
    process.stderr.write(`OPENSLACK_MCP_HTTP_START_CODE:${error.message}\n`);
  }
  process.exit(1);
}

process.stderr.write(
  `${JSON.stringify({ event: 'openslack_mcp_http_started', host: service.host, port: service.port })}\n`,
);
let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  try {
    await service.close();
  } catch {
    process.exitCode = 1;
    process.stderr.write('OPENSLACK_MCP_HTTP_SHUTDOWN_FAILED\n');
  }
}
process.once('SIGINT', () => {
  void stop();
});
process.once('SIGTERM', () => {
  void stop();
});
