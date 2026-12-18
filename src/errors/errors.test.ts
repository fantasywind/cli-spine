import { describe, expect, it } from 'vitest';
import {
  CORE_ERROR_CODES,
  CliError,
  createErrorMap,
  isCliError,
  redact,
  redactText,
  resolveError,
  usageError,
} from './index.js';

describe('CliError', () => {
  it('is recognised by brand, also across copies', () => {
    const error = new CliError('X', 'm', { details: { a: 1 } });
    expect(isCliError(error)).toBe(true);
    expect(isCliError(new Error('m'))).toBe(false);
    expect(isCliError(null)).toBe(false);
    const foreign = Object.assign(new Error('m'), { code: 'X', [Symbol.for('cli-spine.CliError')]: true });
    expect(isCliError(foreign)).toBe(true);
  });

  it('keeps the cause', () => {
    const cause = new Error('inner');
    expect(new CliError('X', 'm', { cause }).cause).toBe(cause);
  });
});

describe('error maps', () => {
  it('standard maps auth to 4 and network to 5', () => {
    const map = createErrorMap('standard');
    expect(resolveError(new CliError('NOT_LOGGED_IN', 'm'), map).exitCode).toBe(4);
    expect(resolveError(new CliError('NETWORK', 'm'), map).exitCode).toBe(5);
    expect(resolveError(usageError('m'), map).exitCode).toBe(2);
    expect(resolveError(new CliError('ANYTHING', 'm'), map).exitCode).toBe(1);
  });

  it('minimal maps only usage', () => {
    const map = createErrorMap('minimal');
    expect(resolveError(new CliError('NOT_LOGGED_IN', 'm'), map).exitCode).toBe(1);
    expect(resolveError(new CliError('UNKNOWN_COMMAND', 'm'), map).exitCode).toBe(2);
  });

  it('applies public codes, explicit exit codes and plain errors', () => {
    const map = createErrorMap('standard', { NOT_LOGGED_IN: { exitCode: 4, publicCode: 'UNAUTHENTICATED' } });
    expect(resolveError(new CliError('NOT_LOGGED_IN', 'm'), map).code).toBe('UNAUTHENTICATED');
    expect(resolveError(new CliError('X', 'm', { exitCode: 9 }), map).exitCode).toBe(9);
    expect(resolveError(new Error('plain'), map)).toEqual({
      code: 'ERROR',
      message: 'plain',
      exitCode: 1,
      details: {},
    });
    expect(resolveError('text', map).message).toBe('text');
  });

  it('a snapshot of every core code under both bases', () => {
    const table = (base: 'standard' | 'minimal'): Record<string, number> =>
      Object.fromEntries(
        CORE_ERROR_CODES.map((code) => [code, resolveError(new CliError(code, 'm'), createErrorMap(base)).exitCode]),
      );
    expect({ standard: table('standard'), minimal: table('minimal') }).toMatchSnapshot();
  });
});

describe('redaction', () => {
  it('masks secret keys at any depth and keeps ordinary codes', () => {
    expect(
      redact({
        accessToken: 'a',
        nested: { refresh_token: 'r', list: [{ password: 'p', code: 'ENOENT' }] },
        authorizationCode: 'c',
        codeVerifier: 'v',
      }),
    ).toEqual({
      accessToken: '[redacted]',
      nested: { refresh_token: '[redacted]', list: [{ password: '[redacted]', code: 'ENOENT' }] },
      authorizationCode: '[redacted]',
      codeVerifier: '[redacted]',
    });
  });

  it('masks secrets inside text', () => {
    expect(redactText('Authorization: Bearer abc.def')).toBe('Authorization: Bearer [redacted]');
    expect(redactText('basic dXNlcjpwYXNz')).toBe('basic [redacted]');
    expect(redactText('https://user:pw@host/x')).toBe('https://[redacted]@host/x');
    expect(redactText('http://127.0.0.1:1/callback?code=abc&state=s&x=1')).toBe(
      'http://127.0.0.1:1/callback?code=[redacted]&state=[redacted]&x=1',
    );
    expect(redactText('?refresh_token=zzz&client_secret=yy')).toBe(
      '?refresh_token=[redacted]&client_secret=[redacted]',
    );
  });

  it('handles cycles, shared objects, depth, bigint, dates and functions', () => {
    const shared = { v: 1 };
    const cyclic: Record<string, unknown> = { a: shared, b: shared };
    cyclic['self'] = cyclic;
    expect(redact(cyclic)).toEqual({ a: { v: 1 }, b: { v: 1 }, self: '[circular]' });
    const deep = Array.from({ length: 12 }).reduce<Record<string, unknown>>((inner) => ({ x: inner }), { token: 's' });
    expect(JSON.stringify(redact(deep))).toContain('[truncated]');
    expect(JSON.stringify(redact(deep))).not.toContain('"s"');
    expect(redact({ n: 10n, d: new Date(0), f: () => 1 })).toEqual({
      n: '10',
      d: '1970-01-01T00:00:00.000Z',
      f: undefined,
    });
  });

  it('leaves ordinary @ signs alone and masks empty user names', () => {
    expect(redactText('https://example.com?email=a@example.com')).toBe('https://example.com?email=a@example.com');
    expect(redactText('https://:secret@example.com/x')).toBe('https://[redacted]@example.com/x');
    expect(redactText('?api_key=k1&secret=s1')).toBe('?api_key=[redacted]&secret=[redacted]');
  });

  it('survives values that cannot become strings, and inherited code names', () => {
    expect(resolveError(Object.create(null), createErrorMap('minimal')).message).toBe('[unprintable error]');
    expect(resolveError(new CliError('toString', 'm'), createErrorMap('standard')).exitCode).toBe(1);
  });

  it('masks the message as well as the details', () => {
    const resolved = resolveError(
      new CliError('X', 'failed with Bearer secret-token', { details: { token: 't' } }),
      createErrorMap('minimal'),
    );
    expect(resolved.message).not.toContain('secret-token');
    expect(resolved.details).toEqual({ token: '[redacted]' });
  });
});

describe('redaction: round-4 cases', () => {
  it.each([
    ['https://alice@example.com:Secret123@proxy:8080/x', 'https://[redacted]@proxy:8080/x'],
    ['https://user:p@ss@host/', 'https://[redacted]@host/'],
    ['?access-token=a1&oauth2_token=b2', '?access-token=[redacted]&oauth2_token=[redacted]'],
    ['refresh_token=r1&grant_type=refresh_token', 'refresh_token=[redacted]&grant_type=refresh_token'],
    [
      'x-api-key=k&client-secret=s&code-verifier=v',
      'x-api-key=[redacted]&client-secret=[redacted]&code-verifier=[redacted]',
    ],
    ['a=1&amp;state=s', 'a=1&amp;state=[redacted]'],
    ['Authorization: Bearer "quoted"', 'Authorization: Bearer [redacted]'],
    ['Bearer abc:def|ghi', 'Bearer [redacted]'],
    ['code=ENOENT', 'code=ENOENT'],
  ])('%s', (input, expected) => {
    expect(redactText(input)).toBe(expected);
  });

  it('masks secrets in keys too', () => {
    expect(redact({ 'https://u:p@host': 'failed' })).toEqual({ 'https://[redacted]@host': 'failed' });
  });
});

describe('redaction: quoted and wrapped secrets', () => {
  it.each([
    ["Bearer 'secret'", 'Bearer [redacted]'],
    ['Bearer "unterminated', 'Bearer [redacted]'],
    ["Basic 'dXNlcjpwYXNz", 'Basic [redacted]'],
    [
      'body="refresh_token=rt_123&grant_type=refresh_token"',
      'body="refresh_token=[redacted]&grant_type=refresh_token"',
    ],
    ['(client_secret=cs_123)', '(client_secret=[redacted]'],
    ['a=1;session_token=st_123', 'a=1;session_token=[redacted]'],
    ['password="hunter2" next', 'password=[redacted] next'],
    ["api_key='sk-123'", 'api_key=[redacted]'],
    ['new_password=p1 passwd=p2', 'new_password=[redacted] passwd=[redacted]'],
  ])('masks %s', (input, expected) => {
    expect(redactText(input)).toBe(expected);
  });
});
