import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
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

function safeTransitionId(transitionId: string): string {
  if (!TRANSITION_ID_PATTERN.test(transitionId)) {
    throw new HostModuleError('HOST_MODULE_TRANSITION_ID_INVALID');
  }
  return transitionId;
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
    return join(this.#root, 'transitions', `${safeTransitionId(transitionId)}.json`);
  }

  #intentPath(transitionId: string): string {
    return join(this.#root, 'intents', `${safeTransitionId(transitionId)}.json`);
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
    const value = await readOptionalJson(this.#receiptPath(transitionId));
    return value === undefined ? undefined : validateReceipt(value);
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
    const value = await readOptionalJson(this.#intentPath(transitionId));
    return value === undefined ? undefined : normalizeTransitionRequest(value);
  }

  async writeIntent(request: HostModuleTransitionRequest): Promise<void> {
    const normalized = normalizeTransitionRequest(request);
    await atomicWriteJson(this.#intentPath(normalized.transitionId), normalized);
  }

  async writeIntentIfAbsent(request: HostModuleTransitionRequest): Promise<boolean> {
    const normalized = normalizeTransitionRequest(request);
    return atomicWriteJsonExclusive(this.#intentPath(normalized.transitionId), normalized);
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
    const intents: HostModuleTransitionRequest[] = [];
    for (const entry of entries.filter((name) => name.endsWith('.json')).sort()) {
      const source = join(directory, entry);
      const stem = entry.slice(0, -'.json'.length);
      if (!TRANSITION_ID_PATTERN.test(stem)) {
        await this.#quarantineRawIntentFile(source, entry);
        continue;
      }
      let value: unknown;
      try {
        value = await readOptionalJson(source);
        if (value === undefined) continue;
        intents.push(normalizeTransitionRequest(value));
      } catch (error) {
        if (!(error instanceof HostModuleError)) throw error;
        if (
          error.code !== 'HOST_MODULE_STATE_INVALID' &&
          error.code !== 'HOST_MODULE_REQUEST_INVALID' &&
          error.code !== 'HOST_MODULE_TRANSITION_ID_INVALID'
        ) {
          throw error;
        }
        await this.#quarantineRawIntentFile(source, entry);
      }
    }
    return Object.freeze(intents);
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

  async deleteIntent(transitionId: string): Promise<void> {
    await rm(this.#intentPath(transitionId), { force: true });
  }

  async quarantineIntent(transitionId: string, errorCode: string): Promise<void> {
    const safeId = safeTransitionId(transitionId);
    const destination = join(
      this.#root,
      'quarantine',
      `${safeId}.${process.pid}.${randomUUID()}.json`,
    );
    await atomicWriteJson(destination, {
      transitionId: safeId,
      errorCode,
      quarantinedAt: new Date().toISOString(),
    });
    await this.deleteIntent(transitionId);
  }
}
