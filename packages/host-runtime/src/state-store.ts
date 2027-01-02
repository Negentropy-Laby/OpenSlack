import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  HostModuleError,
  HOST_MODULE_DESIRED_STATE_SCHEMA,
  normalizeTransitionRequest,
  validateDesiredState,
  validateReceipt,
  type HostModuleDesiredState,
  type HostModuleTransitionReceipt,
  type HostModuleTransitionRequest,
} from './transition-contract.js';

const TRANSITION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const INTENT_ENVELOPE_SCHEMA = 'openslack.host_module_intent.v1';

export interface HostModuleStateStore {
  readDesiredState(): Promise<HostModuleDesiredState | undefined>;
  writeDesiredState(state: HostModuleDesiredState): Promise<void>;
  readReceipt(transitionId: string): Promise<HostModuleTransitionReceipt | undefined>;
  writeReceipt(receipt: HostModuleTransitionReceipt): Promise<void>;
  writeReceiptIfAbsent(
    receipt: HostModuleTransitionReceipt,
  ): Promise<{ readonly created: boolean; readonly receipt: HostModuleTransitionReceipt }>;
  readIntent(transitionId: string): Promise<HostModuleTransitionRequest | undefined>;
  writeIntent(request: HostModuleTransitionRequest): Promise<void>;
  writeIntentIfAbsent(request: HostModuleTransitionRequest): Promise<boolean>;
  listIntents(): Promise<readonly HostModuleTransitionRequest[]>;
  deleteIntent(transitionId: string): Promise<void>;
  quarantineIntent?(transitionId: string, errorCode: string): Promise<void>;
}

interface IntentEnvelope {
  readonly schema: typeof INTENT_ENVELOPE_SCHEMA;
  readonly sequence: number;
  readonly request: HostModuleTransitionRequest;
}

function safeTransitionId(transitionId: string): string {
  if (!TRANSITION_ID_PATTERN.test(transitionId)) {
    throw new HostModuleError('HOST_MODULE_TRANSITION_ID_INVALID');
  }
  return transitionId;
}

function fileKey(transitionId: string): string {
  return createHash('sha256').update(safeTransitionId(transitionId), 'utf8').digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readOptionalJson(path: string): Promise<unknown | undefined> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new HostModuleError('HOST_MODULE_STATE_READ_FAILED');
  }
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw new HostModuleError('HOST_MODULE_STATE_INVALID');
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function atomicWriteJsonExclusive(path: string, value: unknown): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    try {
      await link(temporary, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

function decodeEnvelope(value: unknown): IntentEnvelope | undefined {
  if (!isRecord(value) || value.schema !== INTENT_ENVELOPE_SCHEMA) return undefined;
  if (
    typeof value.sequence !== 'number' ||
    !Number.isSafeInteger(value.sequence) ||
    value.sequence < 1
  ) {
    throw new HostModuleError('HOST_MODULE_STATE_INVALID');
  }
  return Object.freeze({
    schema: INTENT_ENVELOPE_SCHEMA,
    sequence: value.sequence,
    request: normalizeTransitionRequest(value.request),
  });
}

export class FileHostModuleStateStore implements HostModuleStateStore {
  readonly #root: string;

  constructor(options: { readonly rootDir: string }) {
    this.#root = join(options.rootDir, '.openslack.local', 'host-runtime');
  }

  get root(): string {
    return this.#root;
  }

  get statePath(): string {
    return join(this.#root, 'host-modules.json');
  }

  #receiptPath(transitionId: string): string {
    return join(this.#root, 'transitions', `${fileKey(transitionId)}.json`);
  }

  #intentPath(transitionId: string): string {
    return join(this.#root, 'intents', `${fileKey(transitionId)}.json`);
  }

  #indexPath(): string {
    return join(this.#root, 'intent-sequence.json');
  }

  async readDesiredState(): Promise<HostModuleDesiredState | undefined> {
    const value = await readOptionalJson(this.statePath);
    return value === undefined ? undefined : validateDesiredState(value);
  }

  async writeDesiredState(state: HostModuleDesiredState): Promise<void> {
    const validated = validateDesiredState({
      schema: HOST_MODULE_DESIRED_STATE_SCHEMA,
      records: state.records,
    });
    await atomicWriteJson(this.statePath, validated);
  }

  async readReceipt(transitionId: string): Promise<HostModuleTransitionReceipt | undefined> {
    const path = this.#receiptPath(transitionId);
    let value: unknown;
    try {
      value = await readOptionalJson(path);
    } catch (error) {
      if (error instanceof HostModuleError && error.code === 'HOST_MODULE_STATE_INVALID') {
        await this.#quarantineRawIntentFile(path, `receipt-${fileKey(transitionId)}.json`);
        return undefined;
      }
      throw error;
    }
    if (value === undefined) return undefined;
    try {
      return validateReceipt(value);
    } catch (error) {
      if (error instanceof HostModuleError && error.code === 'HOST_MODULE_STATE_INVALID') {
        await this.#quarantineArbitraryFile(path, `receipt-${fileKey(transitionId)}`, error.code);
        return undefined;
      }
      throw error;
    }
  }

  async writeReceipt(receipt: HostModuleTransitionReceipt): Promise<void> {
    await atomicWriteJson(this.#receiptPath(receipt.transitionId), validateReceipt(receipt));
  }

  async writeReceiptIfAbsent(
    receipt: HostModuleTransitionReceipt,
  ): Promise<{ readonly created: boolean; readonly receipt: HostModuleTransitionReceipt }> {
    const validated = validateReceipt(receipt);
    const created = await atomicWriteJsonExclusive(
      this.#receiptPath(validated.transitionId),
      validated,
    );
    if (created) return { created: true, receipt: validated };
    const existing = await this.readReceipt(validated.transitionId);
    if (!existing) throw new HostModuleError('HOST_MODULE_STATE_READ_FAILED');
    return { created: false, receipt: existing };
  }

  async readIntent(transitionId: string): Promise<HostModuleTransitionRequest | undefined> {
    return this.#readIntentAt(this.#intentPath(transitionId));
  }

  async writeIntent(request: HostModuleTransitionRequest): Promise<void> {
    const normalized = normalizeTransitionRequest(request);
    const path = this.#intentPath(normalized.transitionId);
    let created = false;
    await this.#withQueueLock(async () => {
      const existing = await readOptionalJson(path).catch(() => undefined);
      if (existing !== undefined) {
        const envelope = decodeEnvelope(existing);
        if (!envelope || envelope.request.transitionId !== normalized.transitionId) {
          throw new HostModuleError('HOST_MODULE_STATE_INVALID');
        }
        return;
      }
      const sequence = await this.#allocateSequence();
      await atomicWriteJson(path, {
        schema: INTENT_ENVELOPE_SCHEMA,
        sequence,
        request: normalized,
      } satisfies IntentEnvelope);
      created = true;
    });
    void created;
  }

  async writeIntentIfAbsent(request: HostModuleTransitionRequest): Promise<boolean> {
    const normalized = normalizeTransitionRequest(request);
    const path = this.#intentPath(normalized.transitionId);
    let created = false;
    await this.#withQueueLock(async () => {
      try {
        await stat(path);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new HostModuleError('HOST_MODULE_STATE_READ_FAILED');
        }
      }
      const sequence = await this.#allocateSequence();
      await atomicWriteJson(path, {
        schema: INTENT_ENVELOPE_SCHEMA,
        sequence,
        request: normalized,
      } satisfies IntentEnvelope);
      created = true;
    });
    return created;
  }

  async listIntents(): Promise<readonly HostModuleTransitionRequest[]> {
    const directory = join(this.#root, 'intents');
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([]);
      throw new HostModuleError('HOST_MODULE_STATE_READ_FAILED');
    }
    const ordered: Array<{ sequence: number; request: HostModuleTransitionRequest }> = [];
    for (const entry of entries.filter((name) => name.endsWith('.json')).sort()) {
      const path = join(directory, entry);
      try {
        const value = await readOptionalJson(path);
        if (value === undefined) continue;
        const stem = entry.slice(0, -'.json'.length);
        let envelope: IntentEnvelope | undefined;
        try {
          envelope = decodeEnvelope(value);
        } catch (error) {
          if (!(error instanceof HostModuleError)) throw error;
          if (
            error.code !== 'HOST_MODULE_STATE_INVALID' &&
            error.code !== 'HOST_MODULE_REQUEST_INVALID'
          ) {
            throw error;
          }
          await this.#quarantineRawIntentFile(path, entry);
          continue;
        }
        if (envelope) {
          if (stem !== fileKey(envelope.request.transitionId)) {
            await this.#quarantineRawIntentFile(path, entry);
            continue;
          }
          ordered.push({ sequence: envelope.sequence, request: envelope.request });
          continue;
        }
        // Read-only compatibility for legacy plain-intent files. They migrate
        // on first successful mutation (writeIntent/consume deletion).
        const legacy = normalizeTransitionRequest(value);
        if (entry !== `${legacy.transitionId}.json`) {
          await this.#quarantineRawIntentFile(path, entry);
          continue;
        }
        await this.#withQueueLock(async () => {
          const current = await readOptionalJson(path).catch(() => undefined);
          if (current !== undefined) {
            const migrated = await this.#allocateSequence();
            await atomicWriteJson(this.#intentPath(legacy.transitionId), {
              schema: INTENT_ENVELOPE_SCHEMA,
              sequence: migrated,
              request: legacy,
            } satisfies IntentEnvelope);
            await rm(path, { force: true });
          }
        });
        const migrated = await this.readIntent(legacy.transitionId);
        if (migrated) ordered.push({ sequence: Number.MAX_SAFE_INTEGER, request: migrated });
      } catch (error) {
        if (!(error instanceof HostModuleError)) throw error;
        if (
          error.code === 'HOST_MODULE_STATE_INVALID' ||
          error.code === 'HOST_MODULE_REQUEST_INVALID' ||
          error.code === 'HOST_MODULE_TRANSITION_ID_INVALID'
        ) {
          await this.#quarantineRawIntentFile(path, entry);
          continue;
        }
        throw error;
      }
    }
    // Legacy entries that migrated above are re-read in a final pass so their
    // persisted sequence, not MAX_SAFE_INTEGER, determines ordering.
    if (ordered.some((entry) => entry.sequence === Number.MAX_SAFE_INTEGER)) {
      return this.listIntents();
    }
    return Object.freeze(
      ordered.sort((left, right) => left.sequence - right.sequence).map((entry) => entry.request),
    );
  }

  async deleteIntent(transitionId: string): Promise<void> {
    await rm(this.#intentPath(transitionId), { force: true });
  }

  async quarantineIntent(transitionId: string, errorCode: string): Promise<void> {
    const safeId = safeTransitionId(transitionId);
    const destination = join(
      this.#root,
      'quarantine',
      `intent-${fileKey(safeId)}.${process.pid}.${randomUUID()}.json`,
    );
    await atomicWriteJson(destination, {
      transitionId: safeId,
      errorCode,
      quarantinedAt: new Date().toISOString(),
    });
    await this.deleteIntent(transitionId);
  }

  async #readIntentAt(path: string): Promise<HostModuleTransitionRequest | undefined> {
    const value = await readOptionalJson(path);
    if (value === undefined) return undefined;
    const envelope = decodeEnvelope(value);
    return envelope ? envelope.request : normalizeTransitionRequest(value);
  }

  async #allocateSequence(): Promise<number> {
    const indexPath = this.#indexPath();
    const raw = await readOptionalJson(indexPath);
    let previous = 0;
    if (raw !== undefined) {
      if (
        !isRecord(raw) ||
        raw.schema !== 'openslack.host_module_intent_sequence.v1' ||
        typeof raw.next !== 'number' ||
        !Number.isSafeInteger(raw.next) ||
        raw.next < 1
      ) {
        throw new HostModuleError('HOST_MODULE_STATE_INVALID');
      }
      previous = raw.next - 1;
    }
    if (previous >= Number.MAX_SAFE_INTEGER - 1) {
      throw new HostModuleError('HOST_MODULE_STATE_INVALID');
    }
    const next = previous + 2;
    await atomicWriteJson(indexPath, {
      schema: 'openslack.host_module_intent_sequence.v1',
      next,
    });
    return previous + 1;
  }

  async #withQueueLock<T>(operation: () => Promise<T>): Promise<T> {
    // Directory creation is atomic on POSIX and Windows and excludes other
    // processes sharing this local-dev queue.
    const lockDir = join(this.#root, 'queue.lock');
    await mkdir(dirname(lockDir), { recursive: true, mode: 0o700 });
    for (;;) {
      try {
        await mkdir(lockDir, { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new HostModuleError('HOST_MODULE_STATE_WRITE_FAILED');
        }
        try {
          const metadata = await stat(lockDir);
          if (Date.now() - metadata.mtimeMs > 30_000) {
            await rm(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    try {
      return await operation();
    } finally {
      await rmdir(lockDir).catch(() => undefined);
    }
  }

  async #quarantineRawIntentFile(source: string, entry: string): Promise<void> {
    const quarantine = join(this.#root, 'quarantine');
    const safeName = entry.replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 180);
    const destination = join(quarantine, `${safeName}.${process.pid}.${randomUUID()}.json`);
    try {
      await mkdir(quarantine, { recursive: true, mode: 0o700 });
      await rename(source, destination);
    } catch {
      throw new HostModuleError('HOST_MODULE_STATE_READ_FAILED');
    }
  }

  async #quarantineArbitraryFile(source: string, name: string, errorCode: string): Promise<void> {
    const destination = join(
      this.#root,
      'quarantine',
      `${name}.${process.pid}.${randomUUID()}.json`,
    );
    await atomicWriteJson(destination, { errorCode, quarantinedAt: new Date().toISOString() });
    await rm(source, { force: true });
  }
}
