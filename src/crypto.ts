import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

export const MIN_OTP_LENGTH = 4;
export const MAX_OTP_LENGTH = 10;

/** Generates a uniformly distributed numeric code; leading zeros are kept. */
export function generateOtp(length = 6): string {
  if (!Number.isInteger(length) || length < MIN_OTP_LENGTH || length > MAX_OTP_LENGTH) {
    throw new RangeError(`OTP length must be an integer from ${MIN_OTP_LENGTH} to ${MAX_OTP_LENGTH}`);
  }
  return randomInt(0, 10 ** length)
    .toString()
    .padStart(length, '0');
}

/** HMAC-SHA256 over an unambiguous encoding of `parts`, as hex. */
export function hmac(secret: string, ...parts: string[]): string {
  return createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex');
}

/** Constant-time comparison of two hex digests. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}
