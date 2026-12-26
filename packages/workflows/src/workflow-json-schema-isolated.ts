import { Worker } from 'node:worker_threads';
import { WORKFLOW_OUTPUT_SCHEMA_BUDGET } from '@openslack/core';
import type { JsonSchemaValidationIssue } from './workflow-json-schema.js';

const DEFAULT_TIMEOUT_MS = 250;
const MAX_PATTERN_LENGTH = 256;
const MAX_PATTERN_VALUE_LENGTH = 16 * 1024;

const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const supportedKeywords = new Set(['type','enum','const','minimum','maximum','exclusiveMinimum','exclusiveMaximum','minLength','maxLength','pattern','items','minItems','maxItems','properties','required','additionalProperties','allOf','anyOf','oneOf']);
const annotationKeywords = new Set(['$schema','$id','title','description','default','examples','deprecated','readOnly','writeOnly','format']);

function typeMatches(expected, value) {
  switch (expected) {
    case 'object': return isRecord(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isSafeInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return true;
  }
}

function validate(schema, value, path) {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [{ path, message: 'value is rejected by schema' }];
  if (!isRecord(schema)) return [{ path, message: 'schema must be an object or boolean' }];
  const issues = [];
  for (const key of Object.keys(schema)) {
    if (!supportedKeywords.has(key) && !annotationKeywords.has(key)) {
      issues.push({ path: path + '.' + key, message: 'schema keyword "' + key + '" is not supported' });
    }
  }
  if (Array.isArray(schema.items)) {
    issues.push({ path: path + '.items', message: 'tuple schema items are not supported' });
  }
  for (const keyword of ['exclusiveMinimum', 'exclusiveMaximum']) {
    if (schema[keyword] !== undefined && typeof schema[keyword] !== 'number') {
      issues.push({ path: path + '.' + keyword, message: keyword + ' must be a number in the supported JSON Schema subset' });
    }
  }
  const expected = schema.type;
  if (typeof expected === 'string') {
    if (!typeMatches(expected, value)) return [{ path, message: 'expected type ' + expected }];
  } else if (Array.isArray(expected)) {
    if (!expected.some((entry) => typeof entry === 'string' && typeMatches(entry, value))) {
      return [{ path, message: 'expected one of ' + expected.join(', ') }];
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => Object.is(entry, value))) {
    issues.push({ path, message: 'value is not in enum' });
  }
  if (Object.hasOwn(schema, 'const') && !Object.is(schema.const, value)) {
    issues.push({ path, message: 'value does not match const' });
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum)
      issues.push({ path, message: 'value is below minimum ' + schema.minimum });
    if (typeof schema.maximum === 'number' && value > schema.maximum)
      issues.push({ path, message: 'value is above maximum ' + schema.maximum });
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum)
      issues.push({ path, message: 'value is not above ' + schema.exclusiveMinimum });
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum)
      issues.push({ path, message: 'value is not below ' + schema.exclusiveMaximum });
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength)
      issues.push({ path, message: 'string is shorter than ' + schema.minLength });
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength)
      issues.push({ path, message: 'string is longer than ' + schema.maxLength });
    if (typeof schema.pattern === 'string') {
      if (schema.pattern.length > ${MAX_PATTERN_LENGTH}) {
        issues.push({ path, message: 'schema pattern exceeds safe length' });
      } else if (value.length > ${MAX_PATTERN_VALUE_LENGTH}) {
        issues.push({ path, message: 'string exceeds safe pattern validation length' });
      } else {
        try {
          if (!new RegExp(schema.pattern, 'u').test(value))
            issues.push({ path, message: 'string does not match pattern' });
        } catch {
          issues.push({ path, message: 'schema pattern is invalid' });
        }
      }
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems)
      issues.push({ path, message: 'array has fewer than ' + schema.minItems + ' items' });
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems)
      issues.push({ path, message: 'array has more than ' + schema.maxItems + ' items' });
    if (schema.items !== undefined && !Array.isArray(schema.items)) {
      value.forEach((entry, index) => {
        issues.push(...validate(schema.items, entry, path + '[' + index + ']'));
      });
    }
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((entry) => typeof entry === 'string')
      : [];
    for (const key of required) {
      if (!Object.hasOwn(value, key))
        issues.push({ path: path + '.' + key, message: 'required property is missing' });
    }
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        issues.push(...validate(properties[key], entry, path + '.' + key));
      } else if (schema.additionalProperties === false) {
        issues.push({ path: path + '.' + key, message: 'additional property is not allowed' });
      } else if (isRecord(schema.additionalProperties)) {
        issues.push(...validate(schema.additionalProperties, entry, path + '.' + key));
      }
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) issues.push(...validate(branch, value, path));
  }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((branch) => validate(branch, value, path).length === 0))
      issues.push({ path, message: 'value does not match anyOf' });
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => validate(branch, value, path).length === 0).length;
    if (matches !== 1)
      issues.push({ path, message: 'value does not match exactly one oneOf' });
  }
  return issues;
}

parentPort.on('message', (job) => {
  try {
    const schema = JSON.parse(job.schemaJson);
    const value = JSON.parse(job.valueJson);
    const issues = validate(schema, value, job.path).slice(0, 20);
    parentPort.postMessage({ id: job.id, issues });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'schema validation failed';
    parentPort.postMessage({
      id: job.id,
      issues: [{ path: job.path, message: 'schema validation failed: ' + String(message).slice(0, 200) }],
    });
  }
});
parentPort.postMessage({ ready: true });

`;

export interface IsolatedJsonSchemaValidationOptions {
  readonly timeoutMs?: number;
  /** Propagated cancellation; an aborted job is removed without waiting for a hung worker. */
  readonly signal?: AbortSignal;
  /** Absolute wall-clock deadline in milliseconds since the Unix epoch. */
  readonly deadlineAtMs?: number;
}

interface IsolatedJob {
  readonly id: number;
  readonly schemaJson: string;
  readonly valueJson: string;
  readonly path: string;
  readonly timeoutMs: number;
  readonly deadlineAtMs?: number;
  readonly resolve: (issues: JsonSchemaValidationIssue[]) => void;
  timer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const MAX_ISOLATED_QUEUE = 256;
const ISOLATED_STARTUP_TIMEOUT_MS = 5_000;
let isolatedSequence = 0;
let isolatedWorker: Worker | undefined;
let isolatedReady = false;
let isolatedStartupTimer: NodeJS.Timeout | undefined;
let isolatedActive: IsolatedJob | undefined;
const isolatedQueue: IsolatedJob[] = [];

function finishIsolatedJob(job: IsolatedJob, issues: JsonSchemaValidationIssue[]): void {
  if (job.timer !== undefined) clearTimeout(job.timer);
  if (job.signal !== undefined && job.onAbort !== undefined) {
    job.signal.removeEventListener('abort', job.onAbort);
  }
  job.resolve(issues);
}

function retireIsolatedWorker(reason: JsonSchemaValidationIssue[]): void {
  const worker = isolatedWorker;
  isolatedWorker = undefined;
  isolatedReady = false;
  if (isolatedStartupTimer !== undefined) clearTimeout(isolatedStartupTimer);
  isolatedStartupTimer = undefined;
  const active = isolatedActive;
  isolatedActive = undefined;
  if (worker !== undefined) void worker.terminate().catch(() => undefined);
  if (active !== undefined) finishIsolatedJob(active, reason);
  if (isolatedQueue.length > 0) ensureIsolatedWorker();
}

function dispatchNextIsolatedJob(): void {
  if (!isolatedReady || isolatedActive !== undefined || isolatedWorker === undefined) return;
  const job = isolatedQueue.shift();
  if (job === undefined) return;
  if (job.signal?.aborted) {
    finishIsolatedJob(job, [{ path: job.path, message: 'schema validation aborted' }]);
    dispatchNextIsolatedJob();
    return;
  }
  const remainingDeadline =
    job.deadlineAtMs === undefined
      ? job.timeoutMs
      : Math.min(job.timeoutMs, job.deadlineAtMs - Date.now());
  if (remainingDeadline <= 0) {
    finishIsolatedJob(job, [{ path: job.path, message: 'schema validation timed out' }]);
    dispatchNextIsolatedJob();
    return;
  }
  isolatedActive = job;
  const limit = Math.max(1, Math.ceil(remainingDeadline));
  job.timer = setTimeout(() => {
    if (isolatedActive !== job) return;
    isolatedActive = undefined;
    finishIsolatedJob(job, [{ path: job.path, message: 'schema validation timed out' }]);
    // A timed-out validation may still be consuming CPU on a catastrophic
    // RegExp. Tear down only that worker; queued jobs receive a fresh one.
    retireIsolatedWorker([]);
  }, limit);
  job.timer.unref?.();
  try {
    isolatedWorker.postMessage({
      id: job.id,
      schemaJson: job.schemaJson,
      valueJson: job.valueJson,
      path: job.path,
    });
  } catch {
    isolatedActive = undefined;
    finishIsolatedJob(job, [{ path: job.path, message: 'isolated schema validator unavailable' }]);
    retireIsolatedWorker([]);
  }
}

function ensureIsolatedWorker(): void {
  if (isolatedWorker !== undefined) return;
  let worker: Worker;
  try {
    // Worker startup is deliberately outside the per-validation timeout.
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      resourceLimits: { maxOldGenerationSizeMb: 32 },
    });
  } catch {
    while (isolatedQueue.length > 0) {
      const job = isolatedQueue.shift()!;
      finishIsolatedJob(job, [
        { path: job.path, message: 'isolated schema validator unavailable' },
      ]);
    }
    return;
  }
  isolatedWorker = worker;
  isolatedReady = false;
  worker.unref?.();
  isolatedStartupTimer = setTimeout(() => {
    if (isolatedWorker === worker && !isolatedReady) {
      for (const job of isolatedQueue.splice(0)) {
        finishIsolatedJob(job, [
          { path: job.path, message: 'isolated schema validator unavailable' },
        ]);
      }
      retireIsolatedWorker([]);
    }
  }, ISOLATED_STARTUP_TIMEOUT_MS);
  isolatedStartupTimer.unref?.();
  worker.on('message', (message: unknown) => {
    if (isolatedWorker !== worker) return;
    if (
      message !== null &&
      typeof message === 'object' &&
      (message as { ready?: unknown }).ready === true
    ) {
      isolatedReady = true;
      if (isolatedStartupTimer !== undefined) clearTimeout(isolatedStartupTimer);
      isolatedStartupTimer = undefined;
      dispatchNextIsolatedJob();
      return;
    }
    const job = isolatedActive;
    if (job === undefined) return;
    if (
      !message ||
      typeof message !== 'object' ||
      (message as { id?: unknown }).id !== job.id ||
      !Array.isArray((message as { issues?: unknown }).issues)
    ) {
      isolatedActive = undefined;
      finishIsolatedJob(job, [{ path: job.path, message: 'isolated schema validator failed' }]);
      retireIsolatedWorker([]);
      return;
    }
    isolatedActive = undefined;
    finishIsolatedJob(
      job,
      (message as { issues: JsonSchemaValidationIssue[] }).issues.slice(0, 20),
    );
    dispatchNextIsolatedJob();
  });
  worker.on('error', () => {
    if (isolatedWorker !== worker) return;
    retireIsolatedWorker(
      isolatedActive === undefined
        ? []
        : [{ path: isolatedActive.path, message: 'isolated schema validator failed' }],
    );
  });
  worker.on('exit', (code) => {
    if (isolatedWorker !== worker) return;
    if (code !== 0 || isolatedActive !== undefined) {
      retireIsolatedWorker(
        isolatedActive === undefined
          ? []
          : [{ path: isolatedActive.path, message: 'isolated schema validator failed' }],
      );
    } else {
      isolatedWorker = undefined;
      isolatedReady = false;
      if (isolatedQueue.length > 0) ensureIsolatedWorker();
    }
  });
}

/**
 * Evaluate an author-supplied schema in a bounded, reusable worker. The event
 * loop stays responsive if author-controlled RegExp catastrophically
 * backtracks; that worker is retired and queued work uses a fresh instance.
 * Validation timing begins at dispatch, never during thread startup.
 */
export function validateJsonSchemaSubsetIsolated(
  schema: unknown,
  value: unknown,
  path = '$',
  options: IsolatedJsonSchemaValidationOptions = {},
): Promise<JsonSchemaValidationIssue[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 2_000) {
    throw new TypeError('timeoutMs must be an integer between 10 and 2000.');
  }
  // Match the synchronous validator's canonical JSON value semantics:
  // undefined object fields disappear, undefined/NaN/Infinity become null in
  // arrays, and -0 becomes 0 during JSON round-tripping.
  let schemaJson: string;
  let valueJson: string;
  try {
    schemaJson = JSON.stringify(schema);
    valueJson = JSON.stringify(value ?? null);
    if (schemaJson === undefined || valueJson === undefined) throw new Error('not JSON');
  } catch {
    return Promise.resolve([{ path, message: 'schema value is not JSON-serializable' }]);
  }
  if (options.signal?.aborted) {
    return Promise.resolve([{ path, message: 'schema validation aborted' }]);
  }
  if (options.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs) {
    return Promise.resolve([{ path, message: 'schema validation timed out' }]);
  }
  if (isolatedQueue.length >= MAX_ISOLATED_QUEUE) {
    return Promise.resolve([{ path, message: 'isolated schema validator unavailable' }]);
  }
  return new Promise((resolve) => {
    const job: IsolatedJob = {
      id: ++isolatedSequence,
      schemaJson,
      valueJson,
      path,
      timeoutMs,
      resolve,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.deadlineAtMs === undefined ? {} : { deadlineAtMs: options.deadlineAtMs }),
    };
    if (options.signal !== undefined) {
      job.onAbort = () => {
        if (isolatedActive === job) {
          isolatedActive = undefined;
          finishIsolatedJob(job, [{ path: job.path, message: 'schema validation aborted' }]);
          // A worker running an untrusted pattern cannot be cancelled inside
          // JavaScript; replace it so aborted callers do not block later work.
          retireIsolatedWorker([]);
          return;
        }
        const index = isolatedQueue.indexOf(job);
        if (index >= 0) {
          isolatedQueue.splice(index, 1);
          finishIsolatedJob(job, [{ path: job.path, message: 'schema validation aborted' }]);
        }
      };
      options.signal.addEventListener('abort', job.onAbort, { once: true });
    }
    isolatedQueue.push(job);
    ensureIsolatedWorker();
    dispatchNextIsolatedJob();
  });
}

export async function firstJsonSchemaIssueIsolated(
  schema: unknown,
  value: unknown,
  path = '$',
  options: IsolatedJsonSchemaValidationOptions = {},
): Promise<string | undefined> {
  const issue = (await validateJsonSchemaSubsetIsolated(schema, value, path, options))[0];
  return issue ? `${issue.path}: ${issue.message}` : undefined;
}

export const WORKFLOW_JSON_SCHEMA_PATTERN_LIMITS = Object.freeze({
  maxPatternLength: MAX_PATTERN_LENGTH,
  maxPatternValueLength: MAX_PATTERN_VALUE_LENGTH,
  maxSchemaBytes: WORKFLOW_OUTPUT_SCHEMA_BUDGET.maxBytes,
  maxSchemaDepth: WORKFLOW_OUTPUT_SCHEMA_BUDGET.maxDepth,
  maxSchemaNodes: WORKFLOW_OUTPUT_SCHEMA_BUDGET.maxNodes,
});
