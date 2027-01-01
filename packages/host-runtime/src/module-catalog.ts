import type { TrustedRuntimeModule } from './runtime.js';
import { validMultilineText, validSingleLineText } from './validation.js';

const MODULE_ID_PATTERN = /^[a-z][a-zA-Z0-9]*(?:[.:-][a-zA-Z0-9]+)*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export type HostModuleRisk = 'low' | 'medium' | 'high';

export interface HostModuleDescriptor {
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly digest: string;
  readonly replaceable: boolean;
  readonly requiresApproval: boolean;
  readonly requiredCapabilities: readonly string[];
  readonly effects: readonly string[];
  readonly risk: HostModuleRisk;
}

export interface HostModuleRegistration {
  readonly descriptor: HostModuleDescriptor;
  readonly module: TrustedRuntimeModule;
}

export class HostModuleCatalogError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'HostModuleCatalogError';
    this.code = code;
  }
}

function uniqueStrings(value: unknown, field: string): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.some(
      (entry) =>
        typeof entry !== 'string' || entry.length === 0 || !validSingleLineText(entry, 160),
    )
  ) {
    throw new HostModuleCatalogError(
      'HOST_MODULE_DESCRIPTOR_INVALID',
      `${field} must be an array of bounded strings.`,
    );
  }
  const unique = [...new Set(value as string[])].sort();
  return Object.freeze(unique);
}

export function normalizeHostModuleDescriptor(value: unknown): HostModuleDescriptor {
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof (value as { id?: unknown }).id !== 'string' ||
    !MODULE_ID_PATTERN.test((value as { id: string }).id) ||
    (value as { id: string }).id.length > 96 ||
    typeof (value as { version?: unknown }).version !== 'string' ||
    !VERSION_PATTERN.test((value as { version: string }).version) ||
    (value as { version: string }).version.length > 80 ||
    typeof (value as { description?: unknown }).description !== 'string' ||
    (value as { description: string }).description.length === 0 ||
    !validMultilineText((value as { description: string }).description, 2000) ||
    typeof (value as { digest?: unknown }).digest !== 'string' ||
    !DIGEST_PATTERN.test((value as { digest: string }).digest) ||
    typeof (value as { replaceable?: unknown }).replaceable !== 'boolean' ||
    typeof (value as { requiresApproval?: unknown }).requiresApproval !== 'boolean' ||
    ((value as { risk?: unknown }).risk !== 'low' &&
      (value as { risk?: unknown }).risk !== 'medium' &&
      (value as { risk?: unknown }).risk !== 'high')
  ) {
    throw new HostModuleCatalogError('HOST_MODULE_DESCRIPTOR_INVALID');
  }
  const raw = value as HostModuleDescriptor;
  return Object.freeze({
    id: raw.id,
    version: raw.version,
    description: raw.description,
    digest: raw.digest,
    replaceable: raw.replaceable,
    requiresApproval: raw.requiresApproval,
    requiredCapabilities: uniqueStrings(raw.requiredCapabilities, 'requiredCapabilities'),
    effects: uniqueStrings(raw.effects, 'effects'),
    risk: raw.risk,
  });
}

function keyOf(id: string, version: string): string {
  return `${id}\u0000${version}`;
}

export class HostModuleCatalog {
  readonly #entries = new Map<string, HostModuleRegistration>();

  constructor(registrations: readonly HostModuleRegistration[] = []) {
    for (const registration of registrations) {
      this.register(registration);
    }
  }

  register(registration: HostModuleRegistration): HostModuleDescriptor {
    if (
      typeof registration !== 'object' ||
      registration === null ||
      typeof registration.module !== 'object' ||
      registration.module === null
    ) {
      throw new HostModuleCatalogError('HOST_MODULE_REGISTRATION_INVALID');
    }
    const descriptor = normalizeHostModuleDescriptor(registration.descriptor);
    if (
      registration.module.id !== descriptor.id ||
      registration.module.version !== descriptor.version
    ) {
      throw new HostModuleCatalogError(
        'HOST_MODULE_REGISTRATION_MISMATCH',
        'Registration module identity must match its descriptor.',
      );
    }
    const key = keyOf(descriptor.id, descriptor.version);
    if (this.#entries.has(key)) {
      throw new HostModuleCatalogError(
        'HOST_MODULE_DUPLICATE',
        `Duplicate module ${descriptor.id}@${descriptor.version}.`,
      );
    }
    const normalizedModule: TrustedRuntimeModule = Object.freeze({
      ...registration.module,
      replaceable: descriptor.replaceable,
    });
    this.#entries.set(key, Object.freeze({ descriptor, module: normalizedModule }));
    return descriptor;
  }

  list(): readonly HostModuleDescriptor[] {
    return Object.freeze(
      [...this.#entries.values()]
        .map((entry) => entry.descriptor)
        .sort((left, right) =>
          `${left.id}@${left.version}`.localeCompare(`${right.id}@${right.version}`),
        ),
    );
  }

  getDescriptor(id: string, version: string): HostModuleDescriptor | undefined {
    return this.#entries.get(keyOf(id, version))?.descriptor;
  }

  resolve(id: string, version: string): HostModuleRegistration | undefined {
    return this.#entries.get(keyOf(id, version));
  }

  has(id: string, version: string): boolean {
    return this.#entries.has(keyOf(id, version));
  }
}
