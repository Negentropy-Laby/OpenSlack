// Real independent storage writer. Only synthetic root/control files are touched.
// Preparation: node node_modules/typescript/bin/tsc --build packages/agent-runtime/tsconfig.json
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { createRunStore } from '../../../dist/run-store.js';
import { appendTranscriptEvent } from '../../../dist/transcript.js';
import { waitForRunObservation } from '../../../dist/run-wait.js';
import { isRunPreAcquisitionContention } from '../../../dist/run-ownership.js';
import { ownRunWriterWitness } from '../../../dist/run-process-witness.js';
const {
  positionals: [root, runId, operation],
  values: {
    'hold-until': release,
    'signal-acquired': acquired,
    'wait-for-peer': peerReady,
    'signal-peer': peerSend,
    'release-owner-on-contention': ownerRelease,
  },
} = parseArgs({
  allowPositionals: true,
  options: {
    'hold-until': { type: 'string' },
    'signal-acquired': { type: 'string' },
    'wait-for-peer': { type: 'string' },
    'signal-peer': { type: 'string' },
    'release-owner-on-contention': { type: 'string' },
  },
});
let contended = false;
const nativeOpen = fs.openSync;
fs.openSync = (path, flags, ...args) => {
  const target = String(path).endsWith('run.transaction.lock') && flags === 'wx';
  const fd = nativeOpen(path, flags, ...args);
  if (target && release) {
    if (acquired) fs.writeFileSync(acquired, 'acquired');
    if (peerSend) fs.writeFileSync(peerSend, 'send while writer owns the lock');
    const deadline = performance.now() + 15_000;
    while (!fs.existsSync(release)) {
      if (performance.now() >= deadline)
        throw new Error('Timed out waiting for the fixture owner to be released');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
  return fd;
};
syncBuiltinESMExports();
try {
  ownRunWriterWitness();
  if (peerReady) {
    process.send('writer-ready');
    const deadline = performance.now() + 15_000;
    while (!fs.existsSync(peerReady)) {
      if (fs.existsSync(release) || performance.now() >= deadline)
        throw new Error('Peer did not reach its send gate');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  // Match the async host's pre-acquisition wait. Only an unopened lock can
  // retry; no touched transaction, callback or uncertain result is replayed.
  await waitForRunObservation(
    () => {
      if (operation === 'create')
        createRunStore(root, { sweepOrphans: false }).createRun({
          runId,
          agentId: 'ordered-create-fixture',
          prompt: 'never sent',
          resolvedConfig: { agentId: 'ordered-create-fixture', source: 'test' },
          permissionProfile: { allowedTools: [], deniedTools: [], permissionMode: 'default' },
        });
      else
        appendTranscriptEvent(
          runId,
          {
            type: 'progress',
            timestamp: new Date().toISOString(),
            data: { independentAppend: true },
          },
          root,
        );
    },
    (error) => {
      if (!isRunPreAcquisitionContention(error)) return false;
      if (ownerRelease && !contended) {
        contended = true;
        fs.writeFileSync(ownerRelease, 'release after genuine lock contention');
      }
      return true;
    },
  );
  process.stdout.write(
    JSON.stringify({ operation, outcome: 'committed', ...(ownerRelease && { contended }) }),
  );
} catch (error) {
  process.stdout.write(
    JSON.stringify({
      operation,
      outcome: 'rejected',
      ...(ownerRelease && { contended }),
      code: error.code ?? null,
      alreadyExists: error.message.includes('Run already exists'),
    }),
  );
}
