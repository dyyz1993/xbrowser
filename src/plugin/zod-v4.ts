import { z } from 'zod/v4';
import { asZodSchema } from '../utils/zod-internal.js';

type Schema = z.core.JSONSchema.JSONSchema;
type JsonType = Schema | boolean;

/**
 * A plugin may have its own copy of Zod. Use the version marker rather than
 * instanceof, then let Zod describe the input or output side of the schema.
 * The framework's v3 reflector remains the fallback for legacy plugins.
 */
function describe(schema: unknown, io: 'input' | 'output'): Schema | undefined {
  if (!schema || typeof schema !== 'object' || !('_zod' in schema)) return;
  try {
    return z.toJSONSchema(schema as z.ZodType, { io, unrepresentable: 'any' });
  } catch {
    // An unsupported custom schema should not break help for the entire plugin.
    return undefined;
  }
}

function nonNull(schema: JsonType): Schema {
  if (typeof schema === 'boolean') return {};
  const choices = schema.anyOf?.filter(item => item.type !== 'null');
  return choices?.length === 1 ? { ...schema, ...choices[0] } : schema;
}

function kind(schema: Schema): string {
  if (schema.enum?.length) return 'enum';
  if (schema.const !== undefined) return 'literal';
  if (schema.type === 'integer') return 'number';
  return schema.type ?? (schema.anyOf || schema.oneOf ? 'union' : 'unknown');
}

// A second copy of Zod has its own metadata registry. A description registered
// by that copy is visible on the field, but not to this copy's JSON exporter.
function descriptionOf(field: unknown): string | undefined {
  for (let i = 0; field && i < 8; i++) {
    const current = asZodSchema(field);
    if (current.description) return current.description;
    field = current._def?.innerType;
  }
}

export function reflectV4Fields(schema: unknown) {
  const json = describe(schema, 'input');
  if (!json?.properties) return;
  const required = new Set(json.required);
  const fields = asZodSchema(schema).shape;
  return Object.entries(json.properties).map(([name, rule]) => {
    const item = nonNull(rule);
    return {
      name,
      type: kind(item),
      required: required.has(name),
      description: item.description ?? descriptionOf(fields?.[name]),
      default: item.default,
      enum: item.enum?.map(String),
    };
  });
}

function summarize(schema: Schema, required: boolean): unknown {
  if (schema.type === 'array' && schema.items && !Array.isArray(schema.items)) {
    return { type: 'array', items: summarize(nonNull(schema.items), true) };
  }
  if (schema.properties) {
    const requiredKeys = new Set(schema.required);
    return Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => {
      const item = nonNull(value);
      return [name, {
        type: kind(item),
        required: requiredKeys.has(name),
        ...(item.description ? { description: item.description } : {}),
      }];
    }));
  }
  return {
    type: kind(schema),
    required,
    ...(schema.description ? { description: schema.description } : {}),
  };
}

export function summarizeV4Result(schema: unknown): unknown {
  const json = describe(schema, 'output');
  return json ? summarize(nonNull(json), true) : undefined;
}
