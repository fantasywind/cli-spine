import { describe, expect, it } from 'vitest';
import { commands, outcome, run } from '../../test/support/command-kit.js';
import { defineCommand, fromJsonSchema, localSource, type CommandDefinition } from './index.js';
import type { Ctx } from '../../test/support/command-kit.js';

const quiet: CommandDefinition<Ctx> = defineCommand<Ctx>({
  path: ['quiet'],
  summary: 'Prints nothing',
  args: fromJsonSchema({ type: 'object', properties: {} }),
  mcp: true,
  execute: async () => outcome({ hidden: true }, { silent: true, exitCode: 4, notes: ['done quietly'] }),
});
const sourceList = [localSource<Ctx>([...commands(), quiet])];

describe('silent outcomes', () => {
  it('prints no result, keeps the exit code and writes notes to stderr', async () => {
    for (const format of ['table', 'json']) {
      const result = await run(['quiet', '-o', format], { sourceList });
      expect([result.code, result.out, result.err]).toEqual([4, '', 'done quietly\n']);
    }
  });

  it('still prints the result of a normal outcome', async () => {
    expect((await run(['status', '-o', 'json'], { sourceList })).out).not.toBe('');
  });
});

describe('renderError', () => {
  it('replaces the error text in table and json formats, and passes the format', async () => {
    const renderError = (error: { code: string; message: string }, format: string): string =>
      `${format}:${error.code}:${error.message}`;
    expect((await run(['doc', 'list'], { renderError })).err).toBe('table:USAGE:Missing required org.\n');
    expect((await run(['doc', 'list', '-o', 'json'], { renderError })).err).toBe('json:USAGE:Missing required org.\n');
  });

  it('falls back to the default text when it returns null, and keeps the exit code', async () => {
    const result = await run(['doc', 'list'], { renderError: () => null });
    expect([result.code, result.err]).toEqual([2, 'Error [USAGE] Missing required org.\n']);
    expect((await run(['doc', 'list'], { renderError: () => 'custom' })).code).toBe(2);
  });
});

describe('outputModes', () => {
  const seen = (): { outputs: unknown[]; options: Record<string, unknown> } => {
    const outputs: unknown[] = [];
    return {
      outputs,
      options: {
        outputModes: {
          human: 'table',
          text: 'table',
          auto: ({ stdoutIsTTY }: { stdoutIsTTY: boolean }) => (stdoutIsTTY ? 'table' : 'json'),
        },
        createContext: (globals: Readonly<Record<string, unknown>>) => (outputs.push(globals['output']), { calls: [] }),
      },
    };
  };

  it('maps custom names to formats, for --output, -o and --format', async () => {
    const { outputs, options } = seen();
    const human = await run(['doc', 'list', '--org', 'x', '-o', 'human'], options);
    expect(human.out).toContain('listed');
    expect((await run(['doc', 'list', '--org', 'x', '--format=text'], options)).out).toContain('listed');
    expect(outputs).toEqual(['table', 'table']);
  });

  it('resolves a function mode from whether stdout is a terminal', async () => {
    const { options } = seen();
    const piped = await run(['doc', 'list', '--org', 'x', '-o', 'auto'], options);
    expect(JSON.parse(piped.out)).toMatchObject({ org: 'x' });
  });

  it('works before the command, with --version and when no command matches', async () => {
    const { options } = seen();
    expect((await run(['-o', 'human', 'doc', 'list', '--org', 'x'], options)).out).toContain('listed');
    expect((await run(['--output', 'human', '--version'], options)).out).toBe('acme 1.2.3\n');
    expect((await run(['-o', 'human'], options)).out).toContain('<command> [options]');
  });

  it('lists every accepted value in the error', async () => {
    const { options } = seen();
    const bad = await run(['doc', 'list', '--org', 'x', '-o', 'xml'], options);
    expect([bad.code, bad.err]).toEqual([
      2,
      'Error [USAGE] --output takes one of table, json, human, text, auto, got "xml".\n',
    ]);
  });

  it('leaves table and json alone when no mode is declared, and rejects names that shadow them', async () => {
    expect((await run(['doc', 'list', '--org', 'x', '-o', 'human'])).err).toContain('--output takes table or json');
    await expect(run(['status'], { outputModes: { json: 'table' } })).rejects.toThrow('outputModes cannot redefine');
  });
});

describe('versionOutput function', () => {
  it('prints exactly what the function returns, adding one newline when missing', async () => {
    const versionOutput = ({ version }: { version: string }): string => JSON.stringify({ version });
    expect((await run(['--version'], { versionOutput })).out).toBe('{"version":"1.2.3"}\n');
    expect((await run(['status', '-v'], { versionOutput: () => 'v\n' })).out).toBe('v\n');
  });
});
