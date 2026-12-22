import { displayWidth } from '../output/index.js';

export const DEFAULT_WIDTH = 80;
/** Notes at the right edge line up here unless a row needs more; a wide terminal does not push them away from their text. */
const NOTES_EDGE = 100;
const MIN_WIDTH = 40;
/** Narrowest description column worth laying out beside the name column. */
const MIN_TEXT_WIDTH = 20;
const INDENT = 2;
const GAP = 2;

/** Page width: the terminal's when `columns` is known, 80 otherwise, never below 40. */
export const pageWidth = (columns: number | undefined): number =>
  Math.max(MIN_WIDTH, columns !== undefined && columns > 0 ? Math.floor(columns) : DEFAULT_WIDTH);

export const pad = (text: string, width: number): string =>
  `${text}${' '.repeat(Math.max(0, width - displayWidth(text)))}`;

interface Atom {
  readonly text: string;
  readonly wide: boolean;
  /** A space came before it in the source. */
  readonly spaced: boolean;
}

/** Punctuation that must not start a line. */
const NO_LINE_START = new Set([...'，。、；：！？）」』】》〉,.;:!?)']);

const atomsOf = (paragraph: string): readonly Atom[] =>
  [...paragraph].reduce<{ atoms: readonly Atom[]; space: boolean }>(
    (state, char) => {
      if (char === ' ') return { ...state, space: true };
      const wide = displayWidth(char) === 2;
      const last = state.atoms.at(-1);
      if (last !== undefined && !wide && !last.wide && !state.space) {
        return { atoms: [...state.atoms.slice(0, -1), { ...last, text: last.text + char }], space: false };
      }
      return { atoms: [...state.atoms, { text: char, wide, spaced: state.space }], space: false };
    },
    { atoms: [], space: false },
  ).atoms;

const hardSplit = (text: string, width: number): readonly string[] =>
  [...text].reduce<readonly string[]>((lines, char) => {
    const last = lines.at(-1);
    return last !== undefined && displayWidth(last) + displayWidth(char) <= width
      ? [...lines.slice(0, -1), last + char]
      : [...lines, char];
  }, []);

const wrapParagraph = (paragraph: string, width: number): readonly string[] => {
  const lines = atomsOf(paragraph).reduce<readonly string[]>((done, atom) => {
    const last = done.at(-1);
    const fits = last !== undefined && displayWidth(last) + (atom.spaced ? 1 : 0) + displayWidth(atom.text) <= width;
    if (last !== undefined && (fits || (atom.wide && NO_LINE_START.has(atom.text)))) {
      return [...done.slice(0, -1), `${last}${atom.spaced ? ' ' : ''}${atom.text}`];
    }
    return [...done, ...(displayWidth(atom.text) > width ? hardSplit(atom.text, width) : [atom.text])];
  }, []);
  return lines.length === 0 ? [''] : lines;
};

/** Break `text` into lines of at most `width` columns: at spaces, and between wide characters. Newlines are kept. */
export const wrapText = (text: string, width: number): readonly string[] =>
  text.split('\n').flatMap((paragraph) => wrapParagraph(paragraph, Math.max(1, width)));

export interface LayoutRow {
  /** Name column: a command path or a flag. */
  readonly left: string;
  readonly text: string;
  /** Notes such as `[string] [default 1]`, right-aligned to the page edge. */
  readonly right?: string;
}

const rowLines = (row: LayoutRow, leftWidth: number, textWidth: number, width: number): readonly string[] => {
  const lead = ' '.repeat(INDENT + leftWidth + GAP);
  const body = row.text === '' ? [] : wrapText(row.text, textWidth);
  const first = `${' '.repeat(INDENT)}${pad(row.left, leftWidth)}`;
  const withLead = body.map((line, index) => (index === 0 ? `${first}${' '.repeat(GAP)}${line}` : `${lead}${line}`));
  const lines = withLead.length === 0 ? [first] : withLead;
  if (row.right === undefined || row.right === '') return lines.map((line) => line.trimEnd());
  const rightWidth = displayWidth(row.right);
  const last = lines.at(-1) ?? first;
  const room = width - displayWidth(last) - rightWidth;
  if (body.length === 0 || room >= GAP) {
    return [...lines.slice(0, -1), `${last}${' '.repeat(Math.max(1, room))}${row.right}`];
  }
  return [...lines, `${' '.repeat(Math.max(0, width - rightWidth))}${row.right}`];
};

/** The text under a name that is too wide to share a line with it. */
const stacked = (row: LayoutRow, width: number): readonly string[] => {
  const inner = Math.max(MIN_TEXT_WIDTH, width - INDENT - 4);
  return [
    `${' '.repeat(INDENT)}${row.left}`,
    ...(row.text === '' ? [] : wrapText(row.text, inner).map((line) => `${' '.repeat(INDENT + 4)}${line}`)),
    ...(row.right === undefined || row.right === ''
      ? []
      : [`${' '.repeat(Math.max(0, width - displayWidth(row.right)))}${row.right}`]),
  ];
};

/**
 * Name, description and right-hand notes as aligned columns. The description
 * wraps inside its column; the notes sit at the right edge of the last line
 * (on a line of their own when they do not fit), which on a wide page is where
 * the longest row ends, but at least column 100.
 */
export const layoutRows = (rows: readonly LayoutRow[], width: number): readonly string[] => {
  const leftWidth = Math.max(0, ...rows.map((row) => displayWidth(row.left)));
  const natural = rows.map((row) =>
    row.right === undefined || row.right === ''
      ? 0
      : INDENT +
        leftWidth +
        GAP +
        Math.max(0, ...row.text.split('\n').map(displayWidth)) +
        GAP +
        displayWidth(row.right),
  );
  const notesEdge = Math.min(width, Math.max(NOTES_EDGE, ...natural));
  const textWidth = width - INDENT - leftWidth - GAP;
  if (textWidth < MIN_TEXT_WIDTH) return rows.flatMap((row) => stacked(row, width));
  return rows.flatMap((row) => rowLines(row, leftWidth, textWidth, notesEdge));
};
