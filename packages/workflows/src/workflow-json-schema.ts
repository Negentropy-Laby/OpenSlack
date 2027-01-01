export interface JsonSchemaValidationIssue {
  path: string;
  message: string;
}

type JsonRecord = Record<string, unknown>;

export const JSON_SCHEMA_SUPPORTED_KEYWORDS = Object.freeze(
  new Set([
    'type',
    'enum',
    'const',
    'minimum',
    'maximum',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'minLength',
    'maxLength',
    'pattern',
    'items',
    'minItems',
    'maxItems',
    'properties',
    'required',
    'additionalProperties',
    'allOf',
    'anyOf',
    'oneOf',
  ]),
);

export const JSON_SCHEMA_ANNOTATION_KEYWORDS = Object.freeze(
  new Set([
    '$schema',
    '$id',
    'title',
    'description',
    'default',
    'examples',
    'deprecated',
    'readOnly',
    'writeOnly',
    'format',
    '$comment',
    '$anchor',
    'contentEncoding',
    'contentMediaType',
  ]),
);

const JSON_SCHEMA_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);
const NON_NEGATIVE_INTEGER_KEYWORDS = ['minLength', 'maxLength', 'minItems', 'maxItems'] as const;
const NUMBER_KEYWORDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const;
const STRING_ANNOTATIONS = [
  '$schema',
  '$id',
  '$anchor',
  'title',
  'description',
  'format',
  '$comment',
  'contentEncoding',
  'contentMediaType',
] as const;
const BOOLEAN_ANNOTATIONS = ['deprecated', 'readOnly', 'writeOnly'] as const;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeMatches(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function currentSchemaKeywordIssues(schema: JsonRecord, path: string): JsonSchemaValidationIssue[] {
  const issues: JsonSchemaValidationIssue[] = [];
  const add = (keyword: string, message: string): void => {
    issues.push({ path: `${path}.${keyword}`, message });
  };
  for (const key of Object.keys(schema)) {
    if (!JSON_SCHEMA_SUPPORTED_KEYWORDS.has(key) && !JSON_SCHEMA_ANNOTATION_KEYWORDS.has(key)) {
      add(key, `schema keyword "${key}" is not supported`);
    }
  }
  if (schema.type !== undefined) {
    const valid =
      (typeof schema.type === 'string' && JSON_SCHEMA_TYPES.has(schema.type)) ||
      (Array.isArray(schema.type) &&
        schema.type.length > 0 &&
        schema.type.every((entry) => typeof entry === 'string' && JSON_SCHEMA_TYPES.has(entry)) &&
        new Set(schema.type).size === schema.type.length);
    if (!valid)
      add('type', 'type must be a JSON Schema type name or a non-empty unique array of them');
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      add('enum', 'enum must be a non-empty array');
    }
  }
  for (const keyword of NUMBER_KEYWORDS) {
    const entry = schema[keyword];
    if (entry !== undefined && (typeof entry !== 'number' || !Number.isFinite(entry))) {
      add(keyword, `${keyword} must be a finite number in the supported JSON Schema subset`);
    }
  }
  for (const keyword of NON_NEGATIVE_INTEGER_KEYWORDS) {
    const entry = schema[keyword];
    if (
      entry !== undefined &&
      (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < 0)
    ) {
      add(keyword, `${keyword} must be a non-negative safe integer`);
    }
  }
  for (const [min, max] of [
    ['minLength', 'maxLength'],
    ['minItems', 'maxItems'],
  ] as const) {
    const low = schema[min];
    const high = schema[max];
    if (typeof low === 'number' && typeof high === 'number' && low > high) {
      add(max, `${max} must be greater than or equal to ${min}`);
    }
  }
  if (schema.pattern !== undefined && typeof schema.pattern !== 'string') {
    add('pattern', 'pattern must be a string');
  }
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      !schema.required.every((entry) => typeof entry === 'string') ||
      new Set(schema.required).size !== schema.required.length
    ) {
      add('required', 'required must be an array of unique strings');
    }
  }
  if (schema.properties !== undefined && !isRecord(schema.properties)) {
    add('properties', 'properties must be an object of schemas');
  }
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== 'boolean' &&
    !isRecord(schema.additionalProperties)
  ) {
    add('additionalProperties', 'additionalProperties must be a boolean or schema');
  }
  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) add('items', 'tuple schema items are not supported');
    else if (typeof schema.items !== 'boolean' && !isRecord(schema.items))
      add('items', 'items must be a schema or boolean');
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    const branches = schema[keyword];
    if (branches !== undefined) {
      if (
        !Array.isArray(branches) ||
        branches.length === 0 ||
        branches.some((branch) => typeof branch !== 'boolean' && !isRecord(branch))
      ) {
        add(keyword, `${keyword} must be a non-empty array of schemas`);
      }
    }
  }
  for (const keyword of STRING_ANNOTATIONS) {
    if (schema[keyword] !== undefined && typeof schema[keyword] !== 'string')
      add(keyword, `${keyword} must be a string annotation`);
  }
  for (const keyword of BOOLEAN_ANNOTATIONS) {
    if (schema[keyword] !== undefined && typeof schema[keyword] !== 'boolean')
      add(keyword, `${keyword} must be a boolean annotation`);
  }
  if (schema.examples !== undefined && !Array.isArray(schema.examples))
    add('examples', 'examples must be an array annotation');
  return issues;
}

/** Validate that every structural schema node belongs to the closed supported subset. */
export function validateJsonSchemaKeywords(
  schema: unknown,
  path = '$',
): JsonSchemaValidationIssue[] {
  if (schema === true || schema === false || schema === undefined) return [];
  if (!isRecord(schema)) return [{ path, message: 'schema must be an object or boolean' }];
  const issues = currentSchemaKeywordIssues(schema, path);
  if (isRecord(schema.properties)) {
    for (const [key, child] of Object.entries(schema.properties)) {
      issues.push(...validateJsonSchemaKeywords(child, `${path}.properties.${key}`));
    }
  } else if (schema.properties !== undefined) {
    issues.push({ path: `${path}.properties`, message: 'properties must be an object of schemas' });
  }
  if (isRecord(schema.additionalProperties)) {
    issues.push(
      ...validateJsonSchemaKeywords(schema.additionalProperties, `${path}.additionalProperties`),
    );
  }
  if (isRecord(schema.items)) {
    issues.push(...validateJsonSchemaKeywords(schema.items, `${path}.items`));
  }
  for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
    const branches = schema[keyword];
    if (branches !== undefined) {
      if (!Array.isArray(branches)) {
        issues.push({ path: `${path}.${keyword}`, message: `${keyword} must be an array` });
      } else {
        branches.forEach((branch, index) => {
          issues.push(...validateJsonSchemaKeywords(branch, `${path}.${keyword}[${index}]`));
        });
      }
    }
  }
  return issues;
}

/**
 * Validate the closed JSON Schema subset used by WorkflowSpec v1.
 *
 * Unsupported structural keywords are rejected rather than silently ignored.
 * Only the explicitly listed annotation keywords are ignored.
 */
function validateNode(schema: unknown, value: unknown, path = '$'): JsonSchemaValidationIssue[] {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [{ path, message: 'value is rejected by schema' }];
  if (!isRecord(schema)) return [{ path, message: 'schema must be an object or boolean' }];

  const issues: JsonSchemaValidationIssue[] = currentSchemaKeywordIssues(schema, path);
  const expected = schema.type;
  if (typeof expected === 'string') {
    if (!typeMatches(expected, value)) {
      return [{ path, message: `expected type ${expected}` }];
    }
  } else if (Array.isArray(expected)) {
    if (!expected.some((entry) => typeof entry === 'string' && typeMatches(entry, value))) {
      return [{ path, message: `expected one of ${expected.join(', ')}` }];
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => Object.is(entry, value))) {
    issues.push({ path, message: 'value is not in enum' });
  }
  if (Object.hasOwn(schema, 'const') && !Object.is(schema.const, value)) {
    issues.push({ path, message: 'value does not match const' });
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      issues.push({ path, message: `value is below minimum ${schema.minimum}` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      issues.push({ path, message: `value is above maximum ${schema.maximum}` });
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      issues.push({ path, message: `value is not above ${schema.exclusiveMinimum}` });
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      issues.push({ path, message: `value is not below ${schema.exclusiveMaximum}` });
    }
  }

  if (typeof value === 'string') {
    // JSON Schema lengths count Unicode code points, matching Go rune counts
    // and the host-module transition contract.
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) {
      issues.push({ path, message: `string is shorter than ${schema.minLength}` });
    }
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
      issues.push({ path, message: `string is longer than ${schema.maxLength}` });
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern, 'u').test(value)) {
          issues.push({ path, message: 'string does not match pattern' });
        }
      } catch {
        issues.push({ path, message: 'schema pattern is invalid' });
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      issues.push({ path, message: `array has fewer than ${schema.minItems} items` });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      issues.push({ path, message: `array has more than ${schema.maxItems} items` });
    }
    if (schema.items !== undefined && !Array.isArray(schema.items)) {
      value.forEach((entry, index) => {
        issues.push(...validateNode(schema.items, entry, `${path}[${index}]`));
      });
    }
  }

  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === 'string')
      : [];
    for (const key of required) {
      if (!Object.hasOwn(value, key)) {
        issues.push({ path: `${path}.${key}`, message: 'required property is missing' });
      }
    }
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        issues.push(...validateNode(properties[key], entry, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        issues.push({ path: `${path}.${key}`, message: 'additional property is not allowed' });
      } else if (isRecord(schema.additionalProperties)) {
        issues.push(...validateNode(schema.additionalProperties, entry, `${path}.${key}`));
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      issues.push(...validateNode(branch, value, path));
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some((branch) => validateNode(branch, value, path).length === 0);
    if (!matches) issues.push({ path, message: 'value does not match anyOf' });
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (branch) => validateNode(branch, value, path).length === 0,
    ).length;
    if (matches !== 1) issues.push({ path, message: 'value does not match exactly one oneOf' });
  }

  return issues;
}

export function validateJsonSchemaSubset(
  schema: unknown,
  value: unknown,
  path = '$',
): JsonSchemaValidationIssue[] {
  // WorkflowSpec values cross JSON boundaries. Normalize the same way as the
  // isolated worker before validation so undefined/NaN/Infinity/-0 agree.
  let normalized: unknown;
  try {
    const serialized = JSON.stringify(value ?? null);
    if (serialized === undefined) throw new Error('not JSON');
    normalized = JSON.parse(serialized);
  } catch {
    return [{ path, message: 'schema value is not JSON-serializable' }];
  }
  return validateNode(schema, normalized, path);
}

export function firstJsonSchemaIssue(
  schema: unknown,
  value: unknown,
  path = '$',
): string | undefined {
  const issue = validateJsonSchemaSubset(schema, value, path)[0];
  return issue ? `${issue.path}: ${issue.message}` : undefined;
}
