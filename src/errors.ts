/** Thrown when a phone number is not a valid Turkish mobile number. */
export class InvalidPhoneNumberError extends Error {
  override readonly name = 'InvalidPhoneNumberError';

  constructor() {
    // The input is deliberately left out: it is personal data and errors get logged.
    super('Not a valid Turkish mobile number');
  }
}

/** Base class for delivery failures. Custom `SmsSender`s should throw this. */
export class SmsSendError extends Error {
  override readonly name: string = 'SmsSendError';

  /**
   * `false` only when the provider definitely did not accept the message.
   * `true` when the outcome is unknown, for example after a timeout.
   */
  mayHaveBeenSent: boolean;

  constructor(message: string, options: { mayHaveBeenSent: boolean; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.mayHaveBeenSent = options.mayHaveBeenSent;
  }
}

export type NetgsmErrorReason =
  /** Code 20: message text invalid or too long. */
  | 'invalid_message'
  /** Code 30, HTTP 401/403: bad credentials, no API access, or IP not allowed. */
  | 'auth'
  /** Code 40: sender name is not defined on the account. */
  | 'invalid_header'
  /** Codes 50 and 51: İYS (commercial message registry) configuration. */
  | 'iys'
  /** Code 70: a parameter is wrong or missing. */
  | 'invalid_request'
  /** Codes 80 and 85, HTTP 429: Netgsm's own sending limits. */
  | 'rate_limited'
  /** Codes 100 and 101, HTTP 5xx: failure on Netgsm's side. */
  | 'server_error'
  /** No response within `timeoutMs`. */
  | 'timeout'
  /** The request failed before a response arrived. */
  | 'network'
  /** An unrecognised code or an unreadable response. */
  | 'unknown';

export interface NetgsmErrorOptions {
  reason: NetgsmErrorReason;
  retryable: boolean;
  mayHaveBeenSent: boolean;
  code?: string | undefined;
  httpStatus?: number | undefined;
  cause?: unknown;
}

/** Thrown by `NetgsmSmsClient`. Never contains credentials or message text. */
export class NetgsmError extends SmsSendError {
  override readonly name = 'NetgsmError';
  readonly reason: NetgsmErrorReason;
  /** Whether the same request could succeed later without changes. */
  readonly retryable: boolean;
  /** Raw Netgsm code such as `"30"`, when the API returned one. */
  readonly code: string | undefined;
  readonly httpStatus: number | undefined;

  constructor(message: string, options: NetgsmErrorOptions) {
    super(message, options);
    this.reason = options.reason;
    this.retryable = options.retryable;
    this.code = options.code;
    this.httpStatus = options.httpStatus;
  }
}
