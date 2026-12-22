import { describe, expect, it } from 'vitest';
import { layoutRows, pageWidth } from './layout.js';

describe('pageWidth', () => {
  it('is the whole terminal, 80 without one, at least 40', () => {
    expect([pageWidth(230), pageWidth(undefined), pageWidth(10)]).toEqual([230, 80, 40]);
  });
});

describe('layoutRows on a wide page', () => {
  const long = 'word '.repeat(24).trim();

  it('keeps a description on one line when the page has room', () => {
    expect(layoutRows([{ left: 'a'.repeat(60), text: long }], 230)).toHaveLength(1);
  });

  it('lines the notes up at column 100, not at the far edge', () => {
    const lines = layoutRows([{ left: '--one', text: 'short', right: '[string]' }], 230);
    expect(lines.map((line) => line.length)).toEqual([100]);
  });

  it('moves every note right when one row needs more than 100 columns', () => {
    const lines = layoutRows(
      [
        { left: '--one', text: long, right: '[string]' },
        { left: '--two', text: 'short', right: '[boolean]' },
      ],
      230,
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(`${long}  [string]`);
    expect(lines[1]).toHaveLength(lines[0]?.length ?? 0);
  });

  it('wraps at the page when the content is wider', () => {
    const lines = layoutRows([{ left: '--one', text: `${long} ${long}`, right: '[string]' }], 120);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(120);
  });
});
