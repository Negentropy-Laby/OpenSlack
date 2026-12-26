import { Worker } from 'node:worker_threads';
import type { JsonSchemaValidationIssue } from './workflow-json-schema.js';

const DEFAULT_TIMEOUT_MS = 250;
const MAX_PATTERN_LENGTH = 256;
const MAX_PATTERN_VALUE_LENGTH = 16 * 1024;

const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

try {
  const schema = JSON.parse(workerData.schemaJson);
  const value = JSON.parse(workerData.valueJson);
  const issues = validate(schema, value, workerData.path).slice(0, 20);
  parentPort.postMessage({ issues });
} catch (error) {
  const message = error instanceof Error ? error.message : 'schema validation failed';
  parentPort.postMessage({
    issues: [{ path: workerData.path, message: 'schema validation failed: ' + String(message).slice(0, 200) }],
  });
}
`;

export interface IsolatedJsonSchemaValidationOptions {
  readonly timeoutMs?: number;
}

/**
 * Evaluate an author-supplied schema in a bounded worker. The event loop stays
 * responsive even if an author-controlled RegExp catastrophically backtracks.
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
  let schemaJson: string;
  let valueJson: string;
  try {
    schemaJson = JSON.stringify(schema);
    valueJson = JSON.stringify(value ?? null);
  } catch {
    return Promise.resolve([{ path, message: 'schema value is not JSON-serializable' }]);
  }
  return new Promise((resolve) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: { schemaJson, valueJson, path },
        resourceLimits: { maxOldGenerationSizeMb: 32 },
      });
    } catch {
      resolve([{ path, message: 'isolated schema validator unavailable' }]);
      return;
    }
    const finish = (issues: JsonSchemaValidationIssue[]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(issues);
    };
    const timer = setTimeout(() => {
      finish([{ path, message: 'schema validation timed out' }]);
      void worker.terminate().catch(() => undefined);
    }, timeoutMs);
    timer.unref?.();
    worker.once('message', (message: unknown) => {
      const issues =
        message !== null &&
        typeof message === 'object' &&
        Array.isArray((message as { issues?: unknown }).issues)
          ? (message as { issues: JsonSchemaValidationIssue[] }).issues.slice(0, 20)
          : [{ path, message: 'isolated schema validator failed' }];
      finish(issues);
      void worker.terminate().catch(() => undefined);
    });
    worker.once('error', () => {
      finish([{ path, message: 'isolated schema validator failed' }]);
    });
    worker.once('exit', (code) => {
      if (!settled && code !== 0) {
        finish([{ path, message: 'isolated schema validator failed' }]);
      }
    });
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
  maxSchemaBytes: 64 * 1024,
  maxSchemaDepth: 32,
  maxSchemaNodes: 4096,
});
