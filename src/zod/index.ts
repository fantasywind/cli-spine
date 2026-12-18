import { z } from 'zod';
import type { ArgSpec, IssueTranslator, JsonObjectSchema } from '../command/index.js';
import { fieldsFromJsonSchema, invalidIssue, missingIssue } from '../command/index.js';

export interface FromZodOptions {
  /** One-letter flags by property name. */
  readonly shorts?: Readonly<Record<string, string>>;
}

const at = (value: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>(
    (current, key) =>
      typeof current === 'object' && current !== null && Object.hasOwn(current, key)
        ? (current as Record<PropertyKey, unknown>)[key]
        : undefined,
    value,
  );

/**
 * An ArgSpec from a zod object. Fields come from its input-side JSON Schema;
 * `validate` is `safeParse`, so defaults and transforms apply and `execute`
 * receives the parsed value.
 */
export const fromZod = (schema: z.ZodObject, options: FromZodOptions = {}): ArgSpec => {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JsonObjectSchema;
  return {
    fields: fieldsFromJsonSchema(json, options.shorts === undefined ? {} : { shorts: options.shorts }),
    jsonSchema: () => json,
    validate: (input, translator?: IssueTranslator) => {
      const result = schema.safeParse(input);
      if (result.success) return { ok: true, value: result.data as Record<string, unknown> };
      return {
        ok: false,
        issues: result.error.issues.map((issue) => {
          const field = issue.path.map(String).join('.') || '(root)';
          return (issue.code === 'invalid_type' || issue.code === 'invalid_value') &&
            at(input, issue.path) === undefined
            ? missingIssue(field, translator)
            : invalidIssue(field, issue.message, translator);
        }),
      };
    },
  };
};
