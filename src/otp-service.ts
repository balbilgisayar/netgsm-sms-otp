import { randomBytes } from 'node:crypto';
import { digestsEqual, generateOtp, hmac, MAX_OTP_LENGTH, MIN_OTP_LENGTH } from './crypto.js';
import { SmsSendError } from './errors.js';
import type { SmsSender } from './netgsm-client.js';
import { normalizeTurkishPhone } from './phone.js';
import type { OtpStore } from './store.js';

export interface MessageContext {
  code: string;
  ttlSeconds: number;
  purpose: string;
}

export interface OtpServiceOptions {
  sms: SmsSender;
  store: OtpStore;
  /** HMAC key, at least 32 characters. Keep it outside the OTP store. */
  secret: string;
  /** Digits per code, 4 to 10. Default 6. */
  length?: number;
  /** Code lifetime. Default 180. */
  ttlSeconds?: number;
  /** Verification attempts allowed per code. Default 5. */
  maxAttempts?: number;
  /** Minimum gap between messages to one phone; 0 disables it. Default 60. */
  resendCooldownSeconds?: number;
  /** Messages allowed per phone in a fixed window. Default 5 per 3600 seconds. */
  rateLimit?: { max: number; windowSeconds: number };
  /** Builds the SMS text. */
  message?: (context: MessageContext) => string;
  /** Prefix for store keys. Default `netgsm-otp`. */
  keyPrefix?: string;
}

export interface PurposeOptions {
  /**
   * What the code is for, e.g. `'login'`. A code only verifies for the purpose
   * it was sent for. Sending limits are shared by all purposes. Default `'default'`.
   */
  purpose?: string;
}

export type SendResult =
  | {
      ok: true;
      /** Normalized number, `+905XXXXXXXXX`. */
      phone: string;
      expiresAt: Date;
      /** Provider message id, when there is one. */
      messageId: string | undefined;
    }
  | { ok: false; reason: 'cooldown' | 'rate_limited'; retryAfterSeconds: number };

export type VerifyResult =
  | { ok: true; phone: string }
  | { ok: false; reason: 'invalid_code'; remainingAttempts: number }
  /** The code is locked; a new one must be requested. */
  | { ok: false; reason: 'too_many_attempts' }
  /** Never sent, expired, already used, or replaced by a newer code. */
  | { ok: false; reason: 'no_active_code' };

interface OtpRecord {
  id: string;
  salt: string;
  hash: string;
  expiresAt: number;
}

const defaultMessage = ({ code, ttlSeconds }: MessageContext): string => {
  const [n, unit] = ttlSeconds % 60 === 0 ? [ttlSeconds / 60, 'minute'] : [ttlSeconds, 'second'];
  return `Your verification code is ${code}. It expires in ${n} ${unit}${n === 1 ? '' : 's'}. Do not share it with anyone.`;
};

/** Issues and verifies one-time passwords. */
export class OtpService {
  readonly #sms: SmsSender;
  readonly #store: OtpStore;
  readonly #secret: string;
  readonly #length: number;
  readonly #ttlSeconds: number;
  readonly #maxAttempts: number;
  readonly #cooldownMs: number;
  readonly #rateMax: number;
  readonly #rateWindowMs: number;
  readonly #message: (context: MessageContext) => string;
  readonly #keyPrefix: string;

  constructor(options: OtpServiceOptions) {
    if (typeof options.secret !== 'string' || options.secret.length < 32) {
      throw new TypeError('secret must be a string of at least 32 characters');
    }
    this.#sms = options.sms;
    this.#store = options.store;
    this.#secret = options.secret;
    this.#length = integer('length', options.length ?? 6, MIN_OTP_LENGTH, MAX_OTP_LENGTH);
    this.#ttlSeconds = integer('ttlSeconds', options.ttlSeconds ?? 180, 1);
    this.#maxAttempts = integer('maxAttempts', options.maxAttempts ?? 5, 1);
    this.#cooldownMs = integer('resendCooldownSeconds', options.resendCooldownSeconds ?? 60, 0) * 1000;
    const rateLimit = options.rateLimit ?? { max: 5, windowSeconds: 3600 };
    this.#rateMax = integer('rateLimit.max', rateLimit.max, 1);
    this.#rateWindowMs = integer('rateLimit.windowSeconds', rateLimit.windowSeconds, 1) * 1000;
    this.#message = options.message ?? defaultMessage;
    this.#keyPrefix = options.keyPrefix ?? 'netgsm-otp';
  }

  /**
   * Generates a code and sends it, replacing any earlier code for the same
   * phone and purpose. The code itself is never returned.
   *
   * @throws {InvalidPhoneNumberError} for an invalid phone number.
   * @throws {SmsSendError} when delivery fails (`NetgsmError` from the built-in client).
   */
  async send(phoneInput: string, { purpose = 'default' }: PurposeOptions = {}): Promise<SendResult> {
    const phone = normalizeTurkishPhone(phoneInput);
    const id = randomBytes(16).toString('hex');

    const cooldownKey = this.#key('cooldown', phone);
    if (this.#cooldownMs > 0) {
      const cooldown = await this.#store.setIfAbsent(cooldownKey, id, this.#cooldownMs);
      if (!cooldown.created) {
        return { ok: false, reason: 'cooldown', retryAfterSeconds: toSeconds(cooldown.ttlMs) };
      }
    }

    const rate = await this.#store.increment(this.#key('rate', phone), this.#rateWindowMs);
    if (rate.count > this.#rateMax) {
      // Nothing was sent, so do not let a cooldown hide the longer wait.
      await this.#store.compareAndDelete(cooldownKey, id);
      return { ok: false, reason: 'rate_limited', retryAfterSeconds: toSeconds(rate.ttlMs) };
    }

    const code = generateOtp(this.#length);
    const salt = randomBytes(16).toString('hex');
    const ttlMs = this.#ttlSeconds * 1000;
    const expiresAt = Date.now() + ttlMs;
    const record: OtpRecord = { id, salt, hash: this.#hash(salt, phone, purpose, code), expiresAt };
    const recordKey = this.#key('code', phone, purpose);
    const serialized = JSON.stringify(record);

    // Stored before sending, so the code already works when the message lands.
    await this.#store.set(recordKey, serialized, ttlMs);
    try {
      const text = this.#message({ code, ttlSeconds: this.#ttlSeconds, purpose });
      const { id: messageId } = await this.#sms.send(phone, text);
      return { ok: true, phone, expiresAt: new Date(expiresAt), messageId };
    } catch (error) {
      // After an uncertain failure the SMS may still arrive: keep the code usable and the cooldown on.
      if (error instanceof SmsSendError && !error.mayHaveBeenSent) {
        await this.#store.compareAndDelete(recordKey, serialized);
        await this.#store.compareAndDelete(cooldownKey, id);
      }
      throw error;
    }
  }

  /**
   * Checks a code. Every call against an active code uses one attempt, and a
   * code succeeds at most once, even under concurrent calls.
   *
   * @throws {InvalidPhoneNumberError} for an invalid phone number.
   */
  async verify(
    phoneInput: string,
    code: string,
    { purpose = 'default' }: PurposeOptions = {},
  ): Promise<VerifyResult> {
    const phone = normalizeTurkishPhone(phoneInput);
    const recordKey = this.#key('code', phone, purpose);
    const serialized = await this.#store.get(recordKey);
    if (serialized === null) return { ok: false, reason: 'no_active_code' };

    const record = JSON.parse(serialized) as OtpRecord;
    const ttlMs = record.expiresAt - Date.now();
    if (ttlMs <= 0) return { ok: false, reason: 'no_active_code' };

    // Counted before comparing, so parallel guesses cannot exceed the limit.
    const { count } = await this.#store.increment(this.#key('attempts', record.id), ttlMs);
    if (count > this.#maxAttempts) return { ok: false, reason: 'too_many_attempts' };

    const candidate = this.#hash(record.salt, phone, purpose, String(code).trim());
    if (!digestsEqual(candidate, record.hash)) {
      const remainingAttempts = this.#maxAttempts - count;
      return remainingAttempts > 0
        ? { ok: false, reason: 'invalid_code', remainingAttempts }
        : { ok: false, reason: 'too_many_attempts' };
    }

    // Only the caller that removes this exact record wins.
    return (await this.#store.compareAndDelete(recordKey, serialized))
      ? { ok: true, phone }
      : { ok: false, reason: 'no_active_code' };
  }

  #hash(salt: string, phone: string, purpose: string, code: string): string {
    return hmac(this.#secret, 'otp', salt, phone, purpose, code);
  }

  /** Keys are HMACs too, so phone numbers never reach the store. */
  #key(kind: string, ...parts: string[]): string {
    return `${this.#keyPrefix}:${kind}:${hmac(this.#secret, 'key', kind, ...parts)}`;
  }
}

function toSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

function integer(name: string, value: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      max === Number.MAX_SAFE_INTEGER
        ? `${name} must be an integer of at least ${min}`
        : `${name} must be an integer from ${min} to ${max}`,
    );
  }
  return value;
}
