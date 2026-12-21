import { resolveError, type ResolvedError, type ResolvedErrorMap } from '../errors/index.js';
import type { Translator } from '../i18n/index.js';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** East Asian Wide and Fullwidth ranges (Unicode 15), plus the main emoji blocks. */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4],
  [0x17000, 0x18cff],
  [0x1b000, 0x1b2ff],
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f200, 0x1f251],
  [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f7e0, 0x1f7eb],
  [0x1f90c, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x3fffd],
];

const isWide = (codePoint: number): boolean => {
  let low = 0;
  let high = WIDE.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = WIDE[middle];
    if (range === undefined) return false;
    if (codePoint < range[0]) high = middle - 1;
    else if (codePoint > range[1]) low = middle + 1;
    else return true;
  }
  return false;
};

const ZERO_WIDTH_RANGES: readonly (readonly [number, number])[] = [
  [0x0300, 0x036f],
  [0x0483, 0x0489],
  [0x0591, 0x05bd],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2064],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
];

const isZeroWidth = (grapheme: string): boolean =>
  [...grapheme].every((char) => {
    const code = char.codePointAt(0) ?? 0;
    return ZERO_WIDTH_RANGES.some(([low, high]) => code >= low && code <= high);
  });

const graphemeWidth = (grapheme: string): number => {
  const first = grapheme.codePointAt(0) ?? 0;
  if (isZeroWidth(grapheme)) return 0;
  // An emoji presentation selector or a ZWJ sequence renders as one wide glyph.
  if (grapheme.includes('\ufe0f') || grapheme.includes('\u200d')) return 2;
  return isWide(first) ? 2 : 1;
};

/** Columns `text` takes in a terminal, counted per grapheme. */
export const displayWidth = (text: string): number =>
  [...segmenter.segment(text)].reduce((sum, part) => sum + graphemeWidth(part.segment), 0);

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Remove terminal escape sequences and control characters; tabs and newlines become spaces. */
export const sanitizeCell = (text: string): string =>
  text
    .replace(ANSI, '')
    .replace(/[\t\n]/g, ' ')
    .replace(CONTROL, '');

/** Like {@link sanitizeCell} but keeps line breaks: for multi-line text such as help. */
export const sanitizeText = (text: string): string =>
  text
    .replace(ANSI, '')
    .split('\n')
    .map((part) => part.replace(/\t/g, ' ').replace(CONTROL, ''))
    .join('\n');

export interface Column<Row> {
  readonly title: string;
  readonly value: (row: Row) => string;
  readonly align?: 'left' | 'right';
}

export interface TableOptions {
  /** Spaces between columns; default 2. */
  readonly gap?: number;
  /** Character for the rule under the header; `null` for none. Default `-`. */
  readonly rule?: string | null;
  /** Printed instead of the table when there are no rows. */
  readonly empty?: string;
}

const pad = (text: string, width: number, align: 'left' | 'right'): string => {
  const gap = ' '.repeat(Math.max(0, width - displayWidth(text)));
  return align === 'right' ? `${gap}${text}` : `${text}${gap}`;
};

/** A plain-text table: each column as wide as its widest cell, wide characters counted as two. */
export const renderTable = <Row>(
  columns: readonly Column<Row>[],
  rows: readonly Row[],
  options: TableOptions = {},
): string => {
  if (rows.length === 0 && options.empty !== undefined) return options.empty;
  const gap = ' '.repeat(options.gap ?? 2);
  const titles = columns.map((column) => sanitizeCell(column.title));
  const cells = rows.map((row) => columns.map((column) => sanitizeCell(column.value(row))));
  const widths = columns.map((_, index) =>
    cells.reduce(
      (widest, line) => Math.max(widest, displayWidth(line[index] ?? '')),
      displayWidth(titles[index] ?? ''),
    ),
  );
  const line = (values: readonly string[]): string =>
    columns
      .map((column, index) => pad(values[index] ?? '', widths[index] ?? 0, column.align ?? 'left'))
      .join(gap)
      .trimEnd();
  const rule = options.rule === undefined ? '-' : options.rule;
  return [
    line(titles),
    ...(rule === null ? [] : [line(widths.map((width) => rule.repeat(width)))]),
    ...cells.map(line),
  ].join('\n');
};

/** Thousands separators on a decimal string, without going through a float. Non-numbers are returned as given. */
export const formatDecimal = (value: string | null | undefined): string => {
  if (value === null || value === undefined || value === '') return '';
  const match = /^(-?)(\d+)(\.\d+)?$/.exec(value.trim());
  if (!match) return value;
  const [, sign = '', integer = '', fraction = ''] = match;
  return `${sign}${integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${fraction}`;
};

export interface Stream {
  readonly write: (chunk: string) => unknown;
  readonly isTTY?: boolean;
}

export interface OutputStreams {
  readonly stdout: Stream;
  readonly stderr: Stream;
}

export type OutputFormat = 'table' | 'json';

export interface OutputSpec {
  readonly defaultFormat: OutputFormat;
  /** `tty`: indent JSON only when stdout is a terminal. */
  readonly jsonIndent: 'tty' | 'always' | 'never';
  readonly helpStream: 'stdout' | 'stderr';
  /** `auto`: a JSON envelope when the output format is json, a text line otherwise. */
  readonly errorFormat: 'auto' | 'json' | 'text';
}

export const DEFAULT_OUTPUT_SPEC: OutputSpec = {
  defaultFormat: 'table',
  jsonIndent: 'always',
  helpStream: 'stdout',
  errorFormat: 'auto',
};

/** Replaces the default error text; return null to keep the default for this error. */
export type ErrorRenderer = (error: ResolvedError, format: OutputFormat) => string | null;

export interface Printable {
  readonly data: unknown;
  readonly text?: string;
  /** Print nothing to stdout (notes still go to stderr). */
  readonly silent?: boolean;
  readonly notes?: readonly string[];
}

export interface Output {
  readonly format: OutputFormat;
  /** The result: JSON in json format, else `text` (falling back to JSON). Always stdout; nothing when `silent`. */
  result(outcome: Printable): void;
  /** A line for people: progress, hints. Always stderr. */
  note(text: string): void;
  help(text: string): void;
  /** Report an error on stderr and return its exit code. */
  error(error: unknown, map: ResolvedErrorMap): number;
}

/** Results go to stdout; everything meant for a person goes to stderr. */
export const createOutput = (
  streams: OutputStreams,
  spec: OutputSpec,
  format: OutputFormat,
  translator: Translator,
  renderError?: ErrorRenderer,
): Output => {
  const indent =
    spec.jsonIndent === 'always' || (spec.jsonIndent === 'tty' && streams.stdout.isTTY === true) ? 2 : undefined;
  const json = (value: unknown): string => `${JSON.stringify(value === undefined ? null : value, null, indent)}\n`;
  const line = (text: string): string => (text.endsWith('\n') ? text : `${text}\n`);
  const note = (text: string): void => {
    streams.stderr.write(line(text));
  };
  return {
    format,
    result: (outcome) => {
      outcome.notes?.forEach(note);
      if (outcome.silent === true) return;
      if (format === 'json' || outcome.text === undefined) streams.stdout.write(json(outcome.data));
      else streams.stdout.write(line(outcome.text));
    },
    note,
    help: (text) => {
      // Help may carry text from a remote command list: no terminal escapes.
      (spec.helpStream === 'stdout' ? streams.stdout : streams.stderr).write(line(sanitizeText(text)));
    },
    error: (error, map) => {
      const resolved = resolveError(error, map);
      const custom = renderError?.(resolved, format) ?? null;
      if (custom !== null) {
        streams.stderr.write(line(custom));
        return resolved.exitCode;
      }
      const asJson = spec.errorFormat === 'json' || (spec.errorFormat === 'auto' && format === 'json');
      if (asJson) {
        const body = {
          code: resolved.code,
          message: resolved.message,
          exitCode: resolved.exitCode,
          ...(Object.keys(resolved.details).length > 0 ? { details: resolved.details } : {}),
        };
        streams.stderr.write(`${JSON.stringify({ error: body })}\n`);
      } else {
        streams.stderr.write(`${translator.messages['error.prefix']} [${resolved.code}] ${resolved.message}\n`);
      }
      return resolved.exitCode;
    },
  };
};
