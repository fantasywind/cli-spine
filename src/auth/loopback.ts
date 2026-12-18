import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CliError, isCliError } from '../errors/index.js';
import type { Translator } from '../i18n/index.js';
import { sanitizeCell } from '../output/index.js';

export const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const CLOSE_GRACE_MS = 1_000;
const MAX_ERROR_TEXT = 200;

export interface LoopbackOptions {
  /** `random` lets the system pick; a list is tried in order. */
  readonly ports: 'random' | readonly number[];
  readonly state: string;
  readonly timeoutMs?: number;
  /** Default `/callback`. */
  readonly callbackPath?: string;
  readonly messages: Translator;
  /** Shown on the page the browser lands on. */
  readonly clientName: string;
  /** Appended to the timeout message (for example how to register the app again). */
  readonly timeoutHint?: string;
}

export interface LoopbackListener {
  readonly port: number;
  readonly redirectUri: string;
  /**
   * Resolves with the authorization code. Rejects with `AUTH_DENIED` (the
   * callback carried `error=`; the code is in `details.oauthError`),
   * `AUTH_TIMEOUT` or `CANCELLED` (closed early).
   */
  readonly result: Promise<{ readonly code: string }>;
  close(): void;
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** Constant-time comparison that also hides the length. */
const sameState = (given: string, expected: string): boolean => timingSafeEqual(digest(given), digest(expected));

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const page = (client: string, message: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>${escapeHtml(client)}</title></head>` +
  `<body style="font-family:system-ui,sans-serif;margin:3rem"><h2>${escapeHtml(message)}</h2></body></html>`;

const tryListen = (port: number): Promise<Server | null> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(null));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });

const bind = async (ports: 'random' | readonly number[], t: Translator): Promise<Server> => {
  if (ports === 'random') {
    const server = await tryListen(0);
    if (server === null) throw new CliError('LOGIN_PORT_BUSY', t.t('auth.portBusy', { ports: 'random' }));
    return server;
  }
  for (const port of ports) {
    const server = await tryListen(port);
    if (server !== null) return server;
  }
  throw new CliError('LOGIN_PORT_BUSY', t.t('auth.portBusy', { ports: ports.join(', ') }), { details: { ports } });
};

/** `close()` alone leaves sockets a browser or tunnel holds open. */
const shutdown = (server: Server): void => {
  server.close();
  server.closeIdleConnections();
  setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS).unref();
};

/**
 * A one-shot callback server on 127.0.0.1. Only `GET <callbackPath>` with
 * `Host: 127.0.0.1:<port>` is considered, and every callback (including
 * `error=`) must carry the expected `state`; anything else is answered with
 * an error page and the wait goes on. The first callback with a matching
 * state ends the wait and closes the server.
 */
export const listenLoopback = async (options: LoopbackOptions): Promise<LoopbackListener> => {
  if (options.state === '') throw new RangeError('state must not be empty');
  if (
    options.ports !== 'random' &&
    (options.ports.length === 0 ||
      !options.ports.every((port) => Number.isInteger(port) && port >= 1 && port <= 65_535))
  )
    throw new RangeError("ports must be 'random' or a non-empty list of port numbers from 1 to 65535");
  if (options.timeoutMs !== undefined && !(Number.isFinite(options.timeoutMs) && options.timeoutMs > 0))
    throw new RangeError('timeoutMs must be a positive finite number');
  if (options.callbackPath !== undefined && !options.callbackPath.startsWith('/'))
    throw new RangeError('callbackPath must start with /');
  const t = options.messages;
  const callbackPath = options.callbackPath ?? '/callback';
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const server = await bind(options.ports, t);
  const port = (server.address() as AddressInfo).port;

  let settle: (outcome: { readonly code: string } | CliError) => void = () => undefined;
  const result = new Promise<{ readonly code: string }>((resolve, reject) => {
    settle = (outcome) => (isCliError(outcome) ? reject(outcome) : resolve(outcome));
  });
  result.catch(() => undefined);

  let done = false;
  const finish = (outcome: { readonly code: string } | CliError): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    settle(outcome);
    shutdown(server);
  };

  const reply = (response: ServerResponse, status: number, message: string): void => {
    response.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      connection: 'close',
    });
    response.end(page(options.clientName, message));
  };

  const clean = (value: string): string => sanitizeCell(value).slice(0, MAX_ERROR_TEXT);

  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    // Once the first valid callback has been seen, nothing else is answered with a success page.
    if (done) return reply(response, 400, t.t('page.badRequest'));
    // Browsers drop the default port from Host.
    const hosts = port === 80 ? ['127.0.0.1:80', '127.0.0.1'] : [`127.0.0.1:${port}`];
    if (request.method !== 'GET' || !hosts.includes(request.headers.host ?? '')) {
      return reply(response, 400, t.t('page.badRequest'));
    }
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
    if (url.pathname !== callbackPath) return reply(response, 404, t.t('page.notFound'));
    const givenState = url.searchParams.get('state');
    if (givenState === null || !sameState(givenState, options.state)) return reply(response, 400, t.t('page.invalid'));

    const rawError = url.searchParams.get('error');
    if (rawError !== null && rawError !== '') {
      const error = clean(rawError);
      if (error === 'access_denied') {
        reply(response, 200, t.t('page.declined'));
        return finish(new CliError('AUTH_DENIED', t.t('auth.denied'), { details: { oauthError: error } }));
      }
      const description = clean(url.searchParams.get('error_description') ?? '');
      const reason = description === '' ? error : `${error}: ${description}`;
      reply(response, 200, t.t('page.failed', { error: reason }));
      return finish(
        new CliError('AUTH_DENIED', t.t('auth.failed', { error: reason }), { details: { oauthError: error } }),
      );
    }
    const code = url.searchParams.get('code');
    if (code === null || code === '') return reply(response, 400, t.t('page.badRequest'));
    reply(response, 200, t.t('page.signedIn', { client: options.clientName }));
    return finish({ code });
  };

  server.on('request', (request, response) => {
    try {
      handle(request, response);
    } catch {
      // Malformed input must never take the process down.
      try {
        if (response.headersSent) response.end();
        else reply(response, 400, t.t('page.badRequest'));
      } catch {
        response.destroy();
      }
    }
  });
  const timer = setTimeout(() => {
    const base = t.t('auth.timeout', { minutes: Math.max(1, Math.round(timeoutMs / 60_000)) });
    const message = options.timeoutHint === undefined ? base : `${base} ${options.timeoutHint}`;
    finish(new CliError('AUTH_TIMEOUT', message, { details: { timeoutMs } }));
  }, timeoutMs);

  return {
    port,
    redirectUri: `http://127.0.0.1:${port}${callbackPath}`,
    result,
    close: () => finish(new CliError('CANCELLED', t.t('auth.failed', { error: 'cancelled' }))),
  };
};
