export interface JsonSchemaValidationIssue {
  path: string;
  message: string;
}

type JsonRecord = Record<string, unknown>;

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

/**
 * Validate the bounded JSON Schema subset used by WorkflowSpec v1.
 *
 * Unsupported keywords are intentionally ignored only for annotation-like
 * fields. Structural keywords are validated recursively; callers that require
 * a stronger schema language must compile that schema in a separate contract.
 */
export function validateJsonSchemaSubset(
  schema: unknown,
  value: unknown,
  path = '$',
): JsonSchemaValidationIssue[] {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [{ path, message: 'value is rejected by schema' }];
  if (!isRecord(schema)) return [{ path, message: 'schema must be an object or boolean' }];

  const issues: JsonSchemaValidationIssue[] = [];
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
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      issues.push({ path, message: `string is shorter than ${schema.minLength}` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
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
        issues.push(...validateJsonSchemaSubset(schema.items, entry, `${path}[${index}]`));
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
        issues.push(...validateJsonSchemaSubset(properties[key], entry, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        issues.push({ path: `${path}.${key}`, message: 'additional property is not allowed' });
      } else if (isRecord(schema.additionalProperties)) {
        issues.push(
          ...validateJsonSchemaSubset(schema.additionalProperties, entry, `${path}.${key}`),
        );
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      issues.push(...validateJsonSchemaSubset(branch, value, path));
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.some(
      (branch) => validateJsonSchemaSubset(branch, value, path).length === 0,
    );
    if (!matches) issues.push({ path, message: 'value does not match anyOf' });
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (branch) => validateJsonSchemaSubset(branch, value, path).length === 0,
    ).length;
    if (matches !== 1) issues.push({ path, message: 'value does not match exactly one oneOf' });
  }

  return issues;
}

export function firstJsonSchemaIssue(
  schema: unknown,
  value: unknown,
  path = '$',
): string | undefined {
  const issue = validateJsonSchemaSubset(schema, value, path)[0];
  return issue ? `${issue.path}: ${issue.message}` : undefined;
}
