import { CommandDefinitionError } from './errors.js';
import { FORBIDDEN_KEYS } from './rules.js';
import { createMessages, createTranslator } from '../i18n/index.js';
import type {
  ArgSpec,
  FieldInfo,
  FieldType,
  IssueTranslator,
  JsonObjectSchema,
  JsonSchemaProperty,
  ValidationResult,
} from './types.js';

const ENGLISH: IssueTranslator = createTranslator('cli', createMessages('en'));

/** kebab-case flag name for a property name. */
export const kebab = (key: string): string =>
  key
    .replace(/[A-Z]/g, (char, offset: number) => (offset === 0 ? char.toLowerCase() : `-${char.toLowerCase()}`))
    .replace(/_/g, '-')
    .replace(/^-+/, '');

export const missingIssue = (field: string, translator: IssueTranslator = ENGLISH): string =>
  translator.t('usage.missingRequired', { field });

export const invalidIssue = (field: string, issue: string, translator: IssueTranslator = ENGLISH): string =>
  translator.t('usage.invalidInput', { field, issue });

const nonNull = (variants: readonly JsonSchemaProperty[]): readonly JsonSchemaProperty[] =>
  variants.filter((variant) => variant.type !== 'null' && !(variant.const === null));

const stringsOf = (values: readonly unknown[] | undefined): readonly string[] | null => {
  const live = values?.filter((value) => value !== null);
  return live !== undefined && live.length > 0 && live.every((value) => typeof value === 'string')
    ? (live as readonly string[])
    : null;
};

const typeOfProperty = (property: JsonSchemaProperty): FieldType => {
  const variants = nonNull(property.anyOf ?? property.oneOf ?? []);
  if (property.anyOf !== undefined || property.oneOf !== undefined) {
    const only = variants.length === 1 ? variants[0] : undefined;
    if (only !== undefined) return typeOfProperty(only);
    return variants.length > 0 && variants.every((variant) => typeOfProperty(variant) === 'string') ? 'string' : 'json';
  }
  const type = Array.isArray(property.type)
    ? nonNull(property.type.map((name) => ({ type: name }))).map((entry) => entry.type)
    : [property.type];
  const only = type.length === 1 ? type[0] : undefined;
  switch (only) {
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
      return only;
    case 'array':
      return property.items !== undefined && typeOfProperty(property.items) === 'string' ? 'string[]' : 'json';
    case undefined:
      if (property.enum !== undefined) return stringsOf(property.enum) === null ? 'json' : 'string';
      return typeof property.const === 'string' ? 'string' : 'json';
    default:
      return 'json';
  }
};

const enumOf = (property: JsonSchemaProperty): readonly string[] | null => {
  const variants = property.anyOf ?? property.oneOf;
  if (variants !== undefined) {
    const live = nonNull(variants);
    const only = live.length === 1 ? live[0] : undefined;
    if (only !== undefined) return enumOf(only);
    const lists = live.map(enumOf);
    return live.length > 1 && lists.every((list) => list !== null) ? lists.flatMap((list) => list ?? []) : null;
  }
  const isArray = Array.isArray(property.type) ? property.type.includes('array') : property.type === 'array';
  if (isArray) return property.items === undefined ? null : enumOf(property.items);
  return stringsOf(property.enum ?? (typeof property.const === 'string' ? [property.const] : undefined));
};

export interface FieldOptions {
  /** One-letter flags by property name. */
  readonly shorts?: Readonly<Record<string, string>>;
}

/** Fields of an object JSON Schema, in property order. */
export const fieldsFromJsonSchema = (schema: JsonObjectSchema, options: FieldOptions = {}): readonly FieldInfo[] => {
  const required = new Set(schema.required ?? []);
  const forbidden = Object.keys(schema.properties ?? {}).find((key) => FORBIDDEN_KEYS.has(key));
  if (forbidden !== undefined) throw new CommandDefinitionError(`"${forbidden}" cannot be a field key.`);
  return Object.entries(schema.properties ?? {}).map(([key, property]) => {
    const short = options.shorts !== undefined && Object.hasOwn(options.shorts, key) ? options.shorts[key] : undefined;
    const type = typeOfProperty(property);
    return {
      key,
      flag: kebab(key),
      type,
      required: required.has(key),
      description: property.description ?? '',
      // Only a string or string[] field has choices to check; any other type reads its value as JSON.
      enumValues: type === 'string' || type === 'string[]' ? enumOf(property) : null,
      defaultValue: property.default,
      ...(short === undefined ? {} : { short }),
    };
  });
};

const actualType = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

const typeMatches = (type: FieldType, value: unknown): boolean => {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'string[]':
      return Array.isArray(value) && value.every((item) => typeof item === 'string');
    case 'json':
      return true;
  }
};

const checkField = (field: FieldInfo, value: unknown, translator: IssueTranslator): string | null => {
  if (!typeMatches(field.type, value)) {
    return invalidIssue(
      field.key,
      translator.t('validate.expectedType', { type: field.type, actual: actualType(value) }),
      translator,
    );
  }
  const choices = field.enumValues;
  if (choices === null) return null;
  const given = Array.isArray(value) ? (value as readonly string[]) : [value as string];
  const bad = given.find((item) => !choices.includes(item));
  return bad === undefined
    ? null
    : translator.t('usage.invalidChoice', { flag: field.flag, choices: choices.join(', '), value: bad });
};

/** A minimal ArgSpec from a JSON Schema: required keys, types and enums. Defaults are filled in; unknown keys pass through. */
export const fromJsonSchema = (schema: JsonObjectSchema, options: FieldOptions = {}): ArgSpec => {
  const fields = fieldsFromJsonSchema(schema, options);
  return {
    fields,
    jsonSchema: () => schema,
    validate: (input, translator = ENGLISH): ValidationResult => {
      const step = fields.map((field) => {
        const given = Object.hasOwn(input, field.key) ? input[field.key] : undefined;
        if (given === undefined || given === null) {
          if (field.defaultValue !== undefined) return { entry: [field.key, field.defaultValue] as const, issue: null };
          return { entry: null, issue: field.required ? missingIssue(field.key, translator) : null };
        }
        return { entry: null, issue: checkField(field, given, translator) };
      });
      const issues = step.flatMap((item) => (item.issue === null ? [] : [item.issue]));
      if (issues.length > 0) return { ok: false, issues };
      const defaults = Object.fromEntries(step.flatMap((item) => (item.entry === null ? [] : [item.entry])));
      return {
        ok: true,
        value: {
          ...Object.fromEntries(
            Object.entries(input).filter(([key, value]) => value !== undefined && !FORBIDDEN_KEYS.has(key)),
          ),
          ...defaults,
        },
      };
    },
  };
};
