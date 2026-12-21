import type { z } from "zod";
import { isRecord } from "./ai/shared/json.js";
import { cachedToolSpec } from "./tools.js";
import type { Tool } from "./types.js";

function fieldSchemas(schema: unknown, key: PropertyKey): unknown[] {
  if (!isRecord(schema)) return [];
  const variants = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(variants)) return variants.flatMap(member => fieldSchemas(member, key));
  if (typeof key === "number") {
    const item = Array.isArray(schema.items) ? schema.items[key] : schema.items;
    return item ? [item] : [];
  }
  const fields = schema.properties;
  if (typeof key === "string" && isRecord(fields) && Object.hasOwn(fields, key)) return [fields[key]];
  return isRecord(schema.additionalProperties) ? [schema.additionalProperties] : [];
}

// Keep the discriminator and required keys when full union members would crowd out the error.
function schemaHint(schemas: unknown[]) {
  const schema = schemas.length === 1 ? schemas[0] : { anyOf: schemas };
  const full = JSON.stringify(schema);
  if (full.length <= 640) return full;
  const shape = JSON.stringify(schema, (key, value: unknown) => {
    if (key === "properties" && isRecord(value)) {
      return Object.fromEntries(Object.entries(value).filter(([, field]) => isRecord(field) && "const" in field));
    }
    if (key === "description" || key === "examples" || key === "additionalProperties") return undefined;
    return value;
  });
  return shape.length <= 640 ? shape : undefined;
}

function describe(value: unknown) {
  if (typeof value === "string") return `string (${value.length} chars)`;
  if (Array.isArray(value)) return `array (${value.length} items)`;
  return value === null ? "null" : typeof value;
}

const short = (text: string) => text.length > 160 ? text.slice(0, 159) + "…" : text;

/** Bound the feedback stored in context. Keep the complete validation error on the issue. */
export function validationFeedback(tool: Tool, args: unknown, issues: z.core.$ZodIssue[]) {
  const schema = cachedToolSpec(tool).inputSchema;
  let text = `Validation error for tool "${tool.def.name}"`;
  for (const [index, issue] of issues.entries()) {
    let value = args;
    let schemas: unknown[] = [schema];
    for (const key of issue.path) {
      value = value !== null && typeof value === "object" && Object.hasOwn(value, key)
        ? Reflect.get(value, key) : undefined;
      schemas = schemas.flatMap(parent => fieldSchemas(parent, key));
    }
    const path = issue.path.map(String).join(".") || "(root)";
    let line = `\n${index + 1}. ${short(path)}: ${short(issue.message)} [${issue.code}, received ${describe(value)}]`;
    if (issue.path.length && schemas.length) {
      const expected = schemaHint(schemas);
      if (expected) line += `\nExpected: ${expected}`;
    }
    if (text.length + line.length > 1600) return text + `\n… ${issues.length - index} more issues`;
    text += line;
  }
  return text;
}
