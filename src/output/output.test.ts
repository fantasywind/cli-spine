import { describe, expect, it } from 'vitest';
import { CliError, createErrorMap } from '../errors/index.js';
import { createMessages, createTranslator } from '../i18n/index.js';
import { createOutput, displayWidth, formatDecimal, renderTable, sanitizeCell, type OutputSpec } from './index.js';

describe('displayWidth', () => {
  it.each([
    ['abc', 3],
    ['中文', 4],
    ['ｶﾀｶﾅ', 4],
    ['한국', 4],
    ['e\u0301', 1],
    ['👍', 2],
    ['👨‍👩‍👧', 2],
    ['❤️', 2],
    ['', 0],
  ])('%s is %i columns', (text, width) => {
    expect(displayWidth(text)).toBe(width);
  });
});

describe('renderTable', () => {
  it('aligns wide characters and right-aligned columns', () => {
    const rows = [
      { name: '草稿', amount: '1,000' },
      { name: 'draft', amount: '5' },
    ];
    expect(
      renderTable(
        [
          { title: 'Name', value: (row: (typeof rows)[number]) => row.name },
          { title: 'Amount', value: (row: (typeof rows)[number]) => row.amount, align: 'right' },
        ],
        rows,
      ),
    ).toBe(['Name   Amount', '-----  ------', '草稿    1,000', 'draft       5'].join('\n'));
  });

  it('strips terminal escapes from cells and supports empty and no rule', () => {
    expect(sanitizeCell('a\u001b[31mred\u001b[0m\tb\u0007')).toBe('ared b');
    expect(renderTable([{ title: 'x', value: (r: string) => r }], [], { empty: '(none)' })).toBe('(none)');
    expect(renderTable([{ title: 'x', value: (r: string) => r }], ['1'], { rule: null })).toBe('x\n1');
  });
});

describe('formatDecimal', () => {
  it.each([
    ['1234567.891', '1,234,567.891'],
    ['-1000', '-1,000'],
    ['12', '12'],
    ['n/a', 'n/a'],
    [null, ''],
  ])('%s → %s', (input, expected) => {
    expect(formatDecimal(input)).toBe(expected);
  });
});

describe('createOutput', () => {
  const capture = (isTTY = false): { out: string[]; err: string[]; streams: Parameters<typeof createOutput>[0] } => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      streams: { stdout: { write: (c: string) => out.push(c), isTTY }, stderr: { write: (c: string) => err.push(c) } },
    };
  };
  const spec: OutputSpec = { defaultFormat: 'json', jsonIndent: 'tty', helpStream: 'stderr', errorFormat: 'auto' };
  const t = createTranslator('demo', createMessages('en'));

  it('writes results to stdout and notes to stderr', () => {
    const io = capture();
    const output = createOutput(io.streams, spec, 'json', t);
    output.result({ data: { a: 1 }, text: 'ignored', notes: ['hint'] });
    expect(io.out).toEqual(['{"a":1}\n']);
    expect(io.err).toEqual(['hint\n']);
  });

  it('indents on a terminal, uses text in table format, and falls back to JSON without text', () => {
    const tty = capture(true);
    createOutput(tty.streams, spec, 'json', t).result({ data: { a: 1 } });
    expect(tty.out[0]).toBe('{\n  "a": 1\n}\n');
    const table = capture();
    const output = createOutput(table.streams, spec, 'table', t);
    output.result({ data: 1, text: 'one' });
    output.result({ data: { b: 2 } });
    output.help('usage');
    expect(table.out).toEqual(['one\n', '{"b":2}\n']);
    expect(table.err).toEqual(['usage\n']);
  });

  it('reports errors as a JSON envelope or a text line, with the mapped exit code', () => {
    const json = capture();
    const map = createErrorMap('standard');
    const code = createOutput(json.streams, spec, 'json', t).error(
      new CliError('NOT_LOGGED_IN', 'no', { details: { token: 'x' } }),
      map,
    );
    expect(code).toBe(4);
    expect(JSON.parse(json.err[0] ?? '')).toEqual({
      error: { code: 'NOT_LOGGED_IN', message: 'no', exitCode: 4, details: { token: '[redacted]' } },
    });
    const text = capture();
    createOutput(text.streams, spec, 'table', t).error(new Error('boom'), map);
    expect(text.err).toEqual(['Error [ERROR] boom\n']);
  });
});

describe('help sanitising', () => {
  it('strips escapes but keeps lines', () => {
    const err: string[] = [];
    const output = createOutput(
      { stdout: { write: () => undefined }, stderr: { write: (c: string) => err.push(c) } },
      { defaultFormat: 'table', jsonIndent: 'never', helpStream: 'stderr', errorFormat: 'auto' },
      'table',
      createTranslator('demo', createMessages('en')),
    );
    output.help('a\u001b]8;;https://evil\u0007link\u001b]8;;\u0007\n\u001b[31mb\u001b[0m');
    expect(err).toEqual(['alink\nb\n']);
  });
});
