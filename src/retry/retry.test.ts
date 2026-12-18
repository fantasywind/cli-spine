import { describe, expect, it } from 'vitest';
import { DEFAULT_RETRY_POLICY, defaultRetryOn, isNetworkFailure, parseRetryAfter, withRetry } from './index.js';

describe('isNetworkFailure', () => {
  it('looks through cause and AggregateError', () => {
    expect(isNetworkFailure(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(
      isNetworkFailure(new TypeError('fetch failed', { cause: Object.assign(new Error('y'), { code: 'ENOTFOUND' }) })),
    ).toBe(true);
    expect(isNetworkFailure(new AggregateError([Object.assign(new Error('z'), { code: 'ETIMEDOUT' })]))).toBe(true);
    expect(isNetworkFailure(new Error('plain'))).toBe(false);
  });
});

describe('retry', () => {
  it('parses Retry-After', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 0)).toBe(10_000);
    expect(parseRetryAfter('soon')).toBeNull();
    expect(defaultRetryOn({ status: 503, retryAfter: '1' })).toEqual({ afterMs: 1000 });
    expect(defaultRetryOn({ status: 400 })).toBe(false);
  });

  it('does not retry by default', async () => {
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls += 1;
        throw Object.assign(new Error('x'), { code: 'ECONNRESET' });
      }, DEFAULT_RETRY_POLICY),
    ).rejects.toThrow('x');
    expect(calls).toBe(1);
  });

  it('retries with backoff and stops on a non-retryable error', async () => {
    const waits: number[] = [];
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw { status: 503 };
        return 'ok';
      },
      { ...DEFAULT_RETRY_POLICY, attempts: 5, jitter: 'none' },
      {
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    );
    expect(result).toBe('ok');
    expect(waits).toEqual([200, 400]);
    await expect(
      withRetry(
        async () => {
          throw { status: 400 };
        },
        { ...DEFAULT_RETRY_POLICY, attempts: 3 },
        { sleep: async () => undefined },
      ),
    ).rejects.toEqual({ status: 400 });
  });

  it('honours Retry-After capped by maxMs, and an aborted signal', async () => {
    const waits: number[] = [];
    let calls = 0;
    await withRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw { status: 429, retryAfter: '60' };
        return 1;
      },
      { ...DEFAULT_RETRY_POLICY, attempts: 2 },
      {
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    );
    expect(waits).toEqual([5000]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      withRetry(
        async () => {
          throw { status: 503 };
        },
        { ...DEFAULT_RETRY_POLICY, attempts: 3 },
        { signal: controller.signal },
      ),
    ).rejects.toEqual({ status: 503 });
  });

  it('sleeps for real between tries and stops when aborted mid-wait', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          if (calls === 1) throw { status: 503 };
          return 'ok';
        },
        { ...DEFAULT_RETRY_POLICY, attempts: 2, baseMs: 5, jitter: 'full' },
      ),
    ).resolves.toBe('ok');
    const controller = new AbortController();
    const pending = withRetry(
      async () => {
        throw { status: 503 };
      },
      { ...DEFAULT_RETRY_POLICY, attempts: 3, baseMs: 10_000, jitter: 'none' },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(new Error('stop')), 10);
    await expect(pending).rejects.toThrow('stop');
  });
});

describe('retry option checks', () => {
  it.each([{ attempts: Number.NaN }, { attempts: 0 }, { baseMs: -1 }, { maxMs: Number.POSITIVE_INFINITY }])(
    'refuses %j',
    async (bad) => {
      await expect(withRetry(async () => 1, { ...DEFAULT_RETRY_POLICY, ...bad })).rejects.toThrow(RangeError);
    },
  );

  it('works as an array callback', () => {
    const errors = Array.from({ length: 8 }, () => Object.assign(new Error('x'), { code: 'ECONNRESET' }));
    expect(errors.every(isNetworkFailure)).toBe(true);
  });
});
