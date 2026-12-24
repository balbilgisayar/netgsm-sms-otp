import { setTimeout as sleep } from 'node:timers/promises';
import { NetgsmError, type NetgsmErrorReason } from './errors.js';
import { normalizeTurkishPhone } from './phone.js';

/** Anything that can deliver a text message. `phone` is E.164 (`+905XXXXXXXXX`). */
export interface SmsSender {
  send(phone: string, message: string): Promise<{ id?: string | undefined }>;
}

export interface HttpRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  /** Aborted when the attempt times out. */
  signal: AbortSignal;
}

export interface HttpResponse {
  status: number;
  body: string;
}

/** Performs one HTTP request. Replace it in tests or to add a proxy. */
export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

export interface NetgsmSmsClientOptions {
  username: string;
  password: string;
  /** Approved sender name (`msgheader`); case-sensitive. */
  header: string;
  /** Set to `'TR'` when messages contain Turkish characters. Omitted by default. */
  encoding?: 'TR' | 'ASCII';
  /** Passed through as `iysfilter`. Omitted by default. */
  iysFilter?: string;
  /** Passed through as `appname`. Omitted by default. */
  appName?: string;
  /** Default `https://api.netgsm.com.tr`. Must be HTTPS unless it is a loopback address. */
  baseUrl?: string;
  /** Per attempt. Default 10000. */
  timeoutMs?: number;
  /** Extra attempts after the first. Default 2. */
  maxRetries?: number;
  /** Base for exponential backoff with jitter. Default 300. */
  retryDelayMs?: number;
  /**
   * Also retry when the message may already have been sent (timeouts, dropped
   * connections, most 5xx). Can deliver and bill duplicates. Default `false`.
   */
  retryUncertain?: boolean;
  transport?: HttpTransport;
}

const CODES: Record<string, { reason: NetgsmErrorReason; retryable: boolean; message: string }> = {
  '20': { reason: 'invalid_message', retryable: false, message: 'Message text is invalid or too long' },
  '30': {
    reason: 'auth',
    retryable: false,
    message: 'Invalid credentials, no API access, or request from an IP that is not allowed',
  },
  '40': { reason: 'invalid_header', retryable: false, message: 'Sender name is not defined on the account' },
  '50': { reason: 'iys', retryable: false, message: 'Account cannot send İYS-controlled messages' },
  '51': { reason: 'iys', retryable: false, message: 'No İYS brand is defined for the account' },
  '70': { reason: 'invalid_request', retryable: false, message: 'A parameter is wrong or missing' },
  '80': { reason: 'rate_limited', retryable: true, message: 'Sending rate limit exceeded' },
  // Clears only after a minute, so an immediate retry would be wasted.
  '85': { reason: 'rate_limited', retryable: false, message: 'Too many messages to the same number' },
  '100': { reason: 'server_error', retryable: true, message: 'Netgsm system error' },
  '101': { reason: 'server_error', retryable: true, message: 'Netgsm system error' },
};

/** Connection failures that happen before any request bytes are sent. */
const NOT_CONNECTED = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Default transport, built on the global `fetch`. */
export const fetchTransport: HttpTransport = async ({ url, ...init }) => {
  // Following a redirect could hand the credentials to another endpoint.
  const response = await fetch(url, { ...init, redirect: 'error' });
  return { status: response.status, body: await response.text() };
};

/** Client for Netgsm's standard SMS endpoint, `POST /sms/rest/v2/send`. */
export class NetgsmSmsClient implements SmsSender {
  readonly #url: string;
  readonly #authorization: string;
  readonly #basePayload: Record<string, string>;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #retryDelayMs: number;
  readonly #retryUncertain: boolean;
  readonly #transport: HttpTransport;

  constructor(options: NetgsmSmsClientOptions) {
    for (const field of ['username', 'password', 'header'] as const) {
      if (!options[field]) throw new TypeError(`Netgsm ${field} is required`);
    }
    const base = new URL(options.baseUrl ?? 'https://api.netgsm.com.tr');
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) {
      throw new TypeError('baseUrl must use HTTPS');
    }

    this.#url = `${base.href.replace(/\/+$/, '')}/sms/rest/v2/send`;
    this.#authorization = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString('base64')}`;
    this.#basePayload = {
      msgheader: options.header,
      ...(options.encoding && { encoding: options.encoding }),
      ...(options.iysFilter && { iysfilter: options.iysFilter }),
      ...(options.appName && { appname: options.appName }),
    };
    this.#timeoutMs = atLeast('timeoutMs', options.timeoutMs ?? 10_000, 1);
    this.#maxRetries = atLeast('maxRetries', options.maxRetries ?? 2, 0);
    this.#retryDelayMs = atLeast('retryDelayMs', options.retryDelayMs ?? 300, 0);
    this.#retryUncertain = options.retryUncertain ?? false;
    this.#transport = options.transport ?? fetchTransport;
  }

  /**
   * Sends one message.
   * @returns Netgsm's job id.
   * @throws {InvalidPhoneNumberError | NetgsmError}
   */
  async send(phone: string, message: string): Promise<{ id: string | undefined }> {
    // The endpoint takes the 10-digit national number: 5XXXXXXXXX.
    const no = normalizeTurkishPhone(phone).slice(3);
    const body = JSON.stringify({ ...this.#basePayload, messages: [{ msg: message, no }] });

    let uncertain = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return parseResponse(await this.#request(body));
      } catch (error) {
        if (!(error instanceof NetgsmError)) throw error;
        // A later clean rejection does not undo an earlier attempt with an unknown outcome.
        uncertain ||= error.mayHaveBeenSent;
        const canRetry = error.retryable && (this.#retryUncertain || !uncertain);
        if (!canRetry || attempt >= this.#maxRetries) {
          error.mayHaveBeenSent = uncertain;
          throw error;
        }
      }
      await sleep(this.#retryDelayMs * 2 ** attempt * (0.5 + Math.random() / 2));
    }
  }

  async #request(body: string): Promise<HttpResponse> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    // Raced rather than left to the signal, so a transport that ignores it still times out.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new NetgsmError(`No response from Netgsm within ${this.#timeoutMs} ms`, {
            reason: 'timeout',
            retryable: true,
            mayHaveBeenSent: true,
          }),
        );
        controller.abort();
      }, this.#timeoutMs);
    });

    try {
      return await Promise.race([
        this.#transport({
          url: this.#url,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: this.#authorization },
          body,
          signal: controller.signal,
        }),
        timeout,
      ]);
    } catch (error) {
      if (error instanceof NetgsmError) throw error;
      throw new NetgsmError('Could not reach Netgsm', {
        reason: 'network',
        retryable: true,
        mayHaveBeenSent: !NOT_CONNECTED.has(connectionErrorCode(error)),
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

function parseResponse({ status, body }: HttpResponse): { id: string | undefined } {
  let data: { code?: unknown; jobid?: unknown } | null = null;
  try {
    data = JSON.parse(body);
  } catch {
    // Not JSON, e.g. a gateway's HTML error page: fall through to the HTTP status.
  }
  const code = data?.code == null ? undefined : String(data.code);

  if (code === '00' && status >= 200 && status < 300) {
    return { id: data?.jobid == null ? undefined : String(data.jobid) };
  }

  // Netgsm reports errors in the body under varying HTTP statuses, so the code wins.
  const known = code === undefined ? undefined : CODES[code];
  if (known) {
    throw new NetgsmError(`${known.message} (Netgsm code ${code})`, {
      reason: known.reason,
      retryable: known.retryable,
      mayHaveBeenSent: false,
      code,
      httpStatus: status,
    });
  }

  const http = { code, httpStatus: status };
  if (status === 401 || status === 403) {
    throw new NetgsmError(`Netgsm refused the request (HTTP ${status})`, {
      ...http, reason: 'auth', retryable: false, mayHaveBeenSent: false,
    });
  }
  if (status === 429) {
    throw new NetgsmError('Netgsm rate limit exceeded (HTTP 429)', {
      ...http, reason: 'rate_limited', retryable: true, mayHaveBeenSent: false,
    });
  }
  if (status >= 500) {
    throw new NetgsmError(`Netgsm server error (HTTP ${status})`, {
      ...http, reason: 'server_error', retryable: true, mayHaveBeenSent: status !== 503,
    });
  }
  throw new NetgsmError(`Unexpected response from Netgsm (HTTP ${status})`, {
    ...http, reason: 'unknown', retryable: false, mayHaveBeenSent: true,
  });
}

function connectionErrorCode(error: unknown): string {
  // fetch() wraps the socket error in `cause`; other transports may throw it directly.
  const e = error as { code?: unknown; cause?: { code?: unknown } } | undefined;
  return String(e?.cause?.code ?? e?.code ?? '');
}

function atLeast(name: string, value: number, min: number): number {
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer of at least ${min}`);
  }
  return value;
}
