/** Opt-in retry for idempotent requests. cli-spine never retries token, code or registration requests. */

export type RetryDecision = boolean | { readonly afterMs: number };

export interface RetryPolicy {
  /** Total tries, including the first. 1 means no retry. */
  readonly attempts: number;
  readonly baseMs: number;
  readonly maxMs: number;
  readonly jitter: 'full' | 'none';
  readonly retryOn: (error: unknown, attempt: number) => RetryDecision;
}

const NETWORK_CODES =
  /^(ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_(CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT|BODY_TIMEOUT))$/;

/** A connection-level failure, looking through `cause` and `AggregateError` (fetch wraps them). */
const networkFailureAt = (error: unknown, depth: number): boolean => {
  if (typeof error !== 'object' || error === null || depth > 4) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && NETWORK_CODES.test(code)) return true;
  const inner = (error as { errors?: unknown }).errors;
  if (Array.isArray(inner) && inner.some((item: unknown) => networkFailureAt(item, depth + 1))) return true;
  return networkFailureAt((error as { cause?: unknown }).cause, depth + 1);
};

export const isNetworkFailure = (error: unknown): boolean => networkFailureAt(error, 0);

/** Thrown by callers to report an HTTP status to {@link defaultRetryOn}. */
export interface HttpStatusError {
  readonly status: number;
  readonly retryAfter?: string | null;
}

const RETRYABLE_STATUS = new Set([408, 429, 502, 503, 504]);

/** Seconds or an HTTP date to milliseconds from `now`; `null` when unreadable. */
export const parseRetryAfter = (value: string | null | undefined, now: number = Date.now()): number | null => {
  if (value === null || value === undefined || value.trim() === '') return null;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
};

/** Network failures and HTTP 408/429/502/503/504, honouring `Retry-After`. */
export const defaultRetryOn = (error: unknown): RetryDecision => {
  if (isNetworkFailure(error)) return true;
  const status = (error as Partial<HttpStatusError> | null)?.status;
  if (typeof status !== 'number' || !RETRYABLE_STATUS.has(status)) return false;
  const after = parseRetryAfter((error as HttpStatusError).retryAfter);
  return after === null ? true : { afterMs: after };
};

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  attempts: 1,
  baseMs: 200,
  maxMs: 5_000,
  jitter: 'full',
  retryOn: defaultRetryOn,
};

export interface RetryOptions {
  readonly signal?: AbortSignal;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly random?: () => number;
}

const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Run `fn`, retrying per `policy` with exponential backoff. */
export const withRetry = async <T>(
  fn: (attempt: number, signal: AbortSignal | undefined) => Promise<T>,
  policy: RetryPolicy,
  options: RetryOptions = {},
): Promise<T> => {
  const sleep = options.sleep ?? abortableSleep;
  const random = options.random ?? Math.random;
  const finite = (value: number): boolean => Number.isFinite(value);
  if (!(finite(policy.attempts) && policy.attempts >= 1))
    throw new RangeError('attempts must be a finite number, 1 or more');
  if (!(finite(policy.baseMs) && policy.baseMs >= 0 && finite(policy.maxMs) && policy.maxMs >= 0))
    throw new RangeError('baseMs and maxMs must be finite numbers, zero or more');
  const attempts = Math.floor(policy.attempts);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(attempt, options.signal);
    } catch (error) {
      if (attempt >= attempts || options.signal?.aborted === true) throw error;
      const decision = policy.retryOn(error, attempt);
      if (decision === false) throw error;
      const backoff = Math.min(policy.maxMs, policy.baseMs * 2 ** (attempt - 1));
      const wait =
        typeof decision === 'object'
          ? Math.min(policy.maxMs, Number.isFinite(decision.afterMs) ? Math.max(0, decision.afterMs) : policy.maxMs)
          : policy.jitter === 'full'
            ? Math.floor(random() * backoff)
            : backoff;
      await sleep(wait, options.signal);
    }
  }
};
