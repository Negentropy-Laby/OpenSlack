#!/usr/bin/env node
// Probe one Service through a kubectl port-forward owned by this process.
// This avoids granting the Kubernetes API server permission through NetworkPolicy.
import { spawn } from 'node:child_process';
import { get } from 'node:http';

const [context, namespace, service, portText, path, pattern = '', workload] = process.argv.slice(2);
const validId = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const port = Number(portText);
if (
  !context ||
  !validId.test(namespace) ||
  !validId.test(service) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535 ||
  !['/health/ready', '/metrics'].includes(path) ||
  (workload !== undefined &&
    !/^(?:deployment|statefulset|pod)\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(workload))
) {
  process.stderr.write(
    'usage: probe-service.mjs CONTEXT NAMESPACE SERVICE PORT PATH [PATTERN [WORKLOAD]]\n',
  );
  process.exit(2);
}
let expected;
try {
  expected = new RegExp(pattern, 'mu');
} catch {
  process.stderr.write('probe-service: PATTERN is not a valid regular expression\n');
  process.exit(2);
}

let kubectl;
let done = false;
let overall;
const stderr = [];
let afterKill;

function finish(code, message) {
  if (done) return;
  done = true;
  clearTimeout(overall);
  clearTimeout(afterKill);
  if (code !== 0 && message) process.stderr.write(`probe-service: ${message}\n`);
  if (kubectl && kubectl.exitCode === null && !kubectl.killed) {
    kubectl.kill('SIGTERM');
    afterKill = setTimeout(() => {
      if (kubectl.exitCode === null) kubectl.kill('SIGKILL');
    }, 2000);
    afterKill.unref();
  }
  process.exitCode = code;
}

let requestAttempts = 0;

function retryRequest(portNumber, error) {
  const transient =
    error?.code === 'ECONNREFUSED' ||
    error?.code === 'ECONNRESET' ||
    error?.code === 'EPIPE' ||
    error?.message === 'socket hang up';
  if (transient && requestAttempts < 25 && !done) {
    requestAttempts += 1;
    setTimeout(() => {
      if (!done) request(portNumber);
    }, 200);
    return;
  }
  finish(1, `request failed: ${error.message}`);
}

function request(portNumber) {
  const request = get(
    { host: '127.0.0.1', port: portNumber, path, agent: false, timeout: 10_000 },
    (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size <= 8 * 1024 * 1024) chunks.push(chunk);
      });
      response.on('error', (error) => retryRequest(portNumber, error));
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const ok = (response.statusCode ?? 0) >= 200 && (response.statusCode ?? 0) < 300;
        finish(ok && expected.test(body) ? 0 : 1, `${path} returned HTTP ${response.statusCode}`);
      });
    },
  );
  request.on('timeout', () => request.destroy(new Error('request timed out')));
  request.on('error', (error) => retryRequest(portNumber, error));
}

let execOutput = '';
const host = `${service}.${namespace}.svc.cluster.local`;
const execScript = `pod_ip=$(hostname -i)\npod_ip=\${pod_ip%% *}\nexec 3<>/dev/tcp/\${pod_ip}/${port}\nprintf 'GET ${path} HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n' >&3\ntimeout 5 cat <&3`;
const kubectlArgs = workload
  ? [
      '--context',
      context,
      '--namespace',
      namespace,
      'exec',
      workload,
      '--',
      '/bin/bash',
      '-ec',
      execScript,
    ]
  : [
      '--context',
      context,
      '--namespace',
      namespace,
      'port-forward',
      '--address',
      '127.0.0.1',
      `svc/${service}`,
      `:${port}`,
    ];
try {
  kubectl = spawn('kubectl', kubectlArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
} catch (error) {
  process.stderr.write(`probe-service: cannot start kubectl: ${error.message}\n`);
  process.exit(1);
}
overall = setTimeout(
  () =>
    finish(
      1,
      `${workload ? 'exec' : 'port-forward'} probe timed out; stdout=${JSON.stringify(execOutput.slice(0, 300))}; stderr=${JSON.stringify(stderr.join('').slice(-1000))}`,
    ),
  30_000,
);
kubectl.on('error', (error) => finish(1, `port-forward failed to start: ${error.message}`));
kubectl.on('exit', (code, signal) => {
  if (workload && !done) {
    const normalized = execOutput.replaceAll('\r\n', '\n');
    const split = normalized.indexOf('\n\n');
    const head = split === -1 ? normalized : normalized.slice(0, split);
    const body = split === -1 ? '' : normalized.slice(split + 2);
    const status = /^HTTP\/\d\.\d (\d{3})/u.exec(head)?.[1];
    const detail = stderr.join('').trim().slice(-1200);
    if (status && Number(status) >= 200 && Number(status) < 300 && (code === 0 || code === 124)) {
      finish(expected.test(body) ? 0 : 1, `${path} returned HTTP ${status}`);
    } else {
      finish(
        1,
        `exec probe failed (${signal ?? code}, HTTP ${status ?? 'none'})${detail ? `: ${detail}` : ''}`,
      );
    }
    return;
  }
  if (!done) {
    const detail = stderr.join('').trim().slice(-1200);
    finish(
      1,
      `port-forward exited before probe completed (${signal ?? code})${detail ? `: ${detail}` : ''}`,
    );
  } else clearTimeout(afterKill);
});
kubectl.stderr.on('data', (chunk) => {
  stderr.push(chunk.toString('utf8'));
  while (stderr.join('').length > 4000) stderr.shift();
});
let buffered = '';
kubectl.stdout.on('data', (chunk) => {
  if (workload) {
    if (execOutput.length < 8 * 1024 * 1024) execOutput += chunk.toString('utf8');
    return;
  }
  buffered = (buffered + chunk.toString('utf8')).slice(-8192);
  const match = /Forwarding from 127\.0\.0\.1:(\d+) -> \d+/u.exec(buffered);
  if (match && !done) {
    buffered = '';
    const localPort = Number(match[1]);
    if (localPort < 1 || localPort > 65535) return finish(1, 'invalid forwarded port');
    request(localPort);
  }
});
