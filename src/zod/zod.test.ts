import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createMessages, createTranslator } from '../i18n/index.js';
import { defineCommand, type Middleware } from '../command/index.js';
import { commands, run, type Ctx } from '../../test/support/command-kit.js';
import { localSource } from '../command/index.js';
import { fromZod } from './index.js';

const schema = z.object({
  org: z.string().describe('Organization'),
  limit: z.number().int().default(20).describe('Page size'),
  tags: z.array(z.string()).optional(),
  kind: z.enum(['a', 'b']).optional(),
  dryRun: z.boolean().optional(),
  note: z.string().nullable().optional(),
  extra: z.object({ n: z.number() }).optional(),
  upper: z
    .string()
    .transform((value) => value.toUpperCase())
    .optional(),
});

describe('fromZod', () => {
  const spec = fromZod(schema, { shorts: { org: 'g' } });

  it('derives fields from the input-side JSON Schema', () => {
    const byKey = Object.fromEntries(spec.fields.map((field) => [field.key, field]));
    expect(byKey['org']).toMatchObject({
      flag: 'org',
      type: 'string',
      required: true,
      description: 'Organization',
      short: 'g',
    });
    expect(byKey['limit']).toMatchObject({ type: 'integer', required: false, defaultValue: 20 });
    expect(byKey['tags']).toMatchObject({ type: 'string[]', required: false });
    expect(byKey['kind']).toMatchObject({ type: 'string', enumValues: ['a', 'b'] });
    expect(byKey['dryRun']).toMatchObject({ flag: 'dry-run', type: 'boolean' });
    expect(byKey['note']).toMatchObject({ type: 'string' });
    expect(byKey['extra']).toMatchObject({ type: 'json' });
    expect(spec.jsonSchema()).toMatchObject({ type: 'object', required: ['org'] });
  });

  it('validates with safeParse, applying defaults and transforms', () => {
    expect(spec.validate({ org: 'x', upper: 'abc' })).toEqual({
      ok: true,
      value: { org: 'x', limit: 20, upper: 'ABC' },
    });
  });

  it('words issues through the translator: missing versus invalid', () => {
    const zh = createTranslator('acme', createMessages('zh-TW'));
    expect(spec.validate({})).toEqual({ ok: false, issues: ['Missing required org.'] });
    expect(spec.validate({}, zh)).toEqual({ ok: false, issues: ['缺少必填參數 org'] });
    const bad = spec.validate({ org: 'x', limit: 'many' });
    expect(bad.ok).toBe(false);
    expect(bad.ok ? [] : bad.issues[0]).toMatch(/^Invalid limit: /);
  });

  it('works end to end through runCli, with middleware filling a required field', async () => {
    const fill: Middleware<Ctx> = async (call, next) => next({ org: 'auto', ...call.input });
    const command = defineCommand<Ctx>({
      path: ['zod', 'go'],
      summary: 'zod command',
      args: spec,
      mcp: true,
      execute: async (input) => ({ data: input }),
    });
    const sources = [localSource<Ctx>([...commands(), command])];
    const filled = await run(['zod', 'go', '--upper', 'q', '-o', 'json'], { sourceList: sources, middleware: [fill] });
    expect(JSON.parse(filled.out)).toEqual({ org: 'auto', limit: 20, upper: 'Q' });
    const missing = await run(['zod', 'go'], { sourceList: sources });
    expect([missing.code, missing.err]).toEqual([2, 'Error [USAGE] Missing required org.\n']);
    const flags = await run(
      [
        'zod',
        'go',
        '-g',
        'o',
        '--tags',
        'a',
        '--tags',
        'b',
        '--dry-run',
        '--extra',
        '{"n":1}',
        '--limit',
        '3',
        '-o',
        'json',
      ],
      { sourceList: sources },
    );
    expect(JSON.parse(flags.out)).toEqual({ org: 'o', limit: 3, tags: ['a', 'b'], dryRun: true, extra: { n: 1 } });
  });
});

describe('fromZod: missing and prototype-named fields', () => {
  it('reports a missing enum as missing, not invalid', () => {
    const spec = fromZod(z.object({ kind: z.enum(['a', 'b']) }));
    const result = spec.validate({});
    expect(result).toEqual({ ok: false, issues: ['Missing required kind.'] });
    expect(spec.validate({ kind: 'z' }).ok).toBe(false);
  });

  it('does not read Object.prototype members as input', () => {
    const spec = fromZod(z.object({ toString: z.string() }));
    expect(spec.validate({})).toEqual({ ok: false, issues: ['Missing required toString.'] });
  });
});
