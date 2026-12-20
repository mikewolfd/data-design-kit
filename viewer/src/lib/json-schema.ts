/**
 * Pure, zero-eval JSON Schema validator for Cloudflare Workers (workerd), Node.js, and strict-CSP browsers.
 * Supports Draft-07 / Draft 2020-12 keywords without `new Function` or dynamic code generation.
 */

export type FormatValidator = (value: string) => boolean;

export type JsonSchemaObject = {
  type?: string | readonly string[];
  const?: unknown;
  enum?: readonly unknown[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  properties?: Record<string, JsonSchemaNode>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchemaNode;
  minProperties?: number;
  maxProperties?: number;
  items?: JsonSchemaNode;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  oneOf?: readonly JsonSchemaNode[];
  anyOf?: readonly JsonSchemaNode[];
  allOf?: readonly JsonSchemaNode[];
  not?: JsonSchemaNode;
  [key: string]: unknown;
};

export type JsonSchemaNode = boolean | JsonSchemaObject;

const MAX_REGEX_CACHE = 256;
const regexCache = new Map<string, RegExp>();

function getPatternRegex(pattern: string): RegExp {
  let cached = regexCache.get(pattern);
  if (cached) {
    regexCache.delete(pattern);
    regexCache.set(pattern, cached);
    return cached;
  }
  try {
    cached = new RegExp(pattern, 'u');
  } catch {
    cached = new RegExp(pattern);
  }
  if (regexCache.size >= MAX_REGEX_CACHE) {
    const oldest = regexCache.keys().next().value;
    if (oldest !== undefined) regexCache.delete(oldest);
  }
  regexCache.set(pattern, cached);
  return cached;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === 'number' && typeof b === 'number' && a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, key) || !deepEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function matchesSingleType(typeName: string, value: unknown): boolean {
  switch (typeName) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    default:
      return false;
  }
}

function codePointLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

export function validateJsonSchema(
  schema: JsonSchemaNode,
  value: unknown,
  formats?: Record<string, FormatValidator>,
): boolean {
  if (typeof schema === 'boolean') return schema;

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesSingleType(t, value))) return false;
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    if (!deepEqual(value, schema.const)) return false;
  }

  if (schema.enum !== undefined) {
    if (!schema.enum.some((option) => deepEqual(value, option))) return false;
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined || schema.maxLength !== undefined) {
      const len = codePointLength(value);
      if (schema.minLength !== undefined && len < schema.minLength) return false;
      if (schema.maxLength !== undefined && len > schema.maxLength) return false;
    }
    if (schema.pattern !== undefined && !getPatternRegex(schema.pattern).test(value)) {
      return false;
    }
    if (schema.format !== undefined && formats && Object.prototype.hasOwnProperty.call(formats, schema.format)) {
      if (!formats[schema.format]!(value)) return false;
    }
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return false;
    if (schema.minimum !== undefined && value < schema.minimum) return false;
    if (schema.maximum !== undefined && value > schema.maximum) return false;
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) return false;
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) return false;
    if (schema.multipleOf !== undefined && schema.multipleOf > 0) {
      const remainder = Math.abs(value % schema.multipleOf);
      if (remainder > 1e-9 && Math.abs(remainder - schema.multipleOf) > 1e-9) return false;
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return false;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
    if (schema.items !== undefined) {
      for (const item of value) {
        if (!validateJsonSchema(schema.items, item, formats)) return false;
      }
    }
    if (schema.uniqueItems) {
      for (let i = 0; i < value.length; i += 1) {
        for (let j = i + 1; j < value.length; j += 1) {
          if (deepEqual(value[i], value[j])) return false;
        }
      }
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) return false;
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) return false;
    if (schema.required !== undefined) {
      for (const reqKey of schema.required) {
        if (
          !Object.prototype.hasOwnProperty.call(value, reqKey) ||
          value[reqKey] === undefined
        ) {
          return false;
        }
      }
    }
    const props = schema.properties;
    for (const key of keys) {
      if (props && Object.prototype.hasOwnProperty.call(props, key)) {
        if (!validateJsonSchema(props[key]!, value[key], formats)) return false;
      } else if (schema.additionalProperties === false) {
        return false;
      } else if (
        schema.additionalProperties !== undefined &&
        schema.additionalProperties !== true
      ) {
        if (!validateJsonSchema(schema.additionalProperties, value[key], formats)) return false;
      }
    }
  }

  if (schema.allOf !== undefined) {
    for (const sub of schema.allOf) {
      if (!validateJsonSchema(sub, value, formats)) return false;
    }
  }

  if (schema.anyOf !== undefined) {
    if (!schema.anyOf.some((sub) => validateJsonSchema(sub, value, formats))) return false;
  }

  if (schema.oneOf !== undefined) {
    let matches = 0;
    for (const sub of schema.oneOf) {
      if (validateJsonSchema(sub, value, formats)) {
        matches += 1;
        if (matches > 1) return false;
      }
    }
    if (matches !== 1) return false;
  }

  if (schema.not !== undefined) {
    if (validateJsonSchema(schema.not, value, formats)) return false;
  }

  return true;
}

/**
 * MCP SDK `jsonSchemaValidator` implementation backed by `validateJsonSchema`.
 * Runs identically in Node.js and Cloudflare Workers (`workerd`) with zero `new Function` / `eval`.
 */
export function createNoEvalJsonSchemaValidator(formats?: Record<string, FormatValidator>) {
  return {
    getValidator<T>(schema: Record<string, unknown>) {
      return (input: unknown) => {
        if (validateJsonSchema(schema as JsonSchemaObject, input, formats)) {
          return {
            valid: true as const,
            data: input as T,
            errorMessage: undefined,
          };
        }
        return {
          valid: false as const,
          data: undefined,
          errorMessage: 'Input failed JSON Schema validation.',
        };
      };
    },
  };
}
