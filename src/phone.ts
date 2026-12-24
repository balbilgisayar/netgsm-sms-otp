import { InvalidPhoneNumberError } from './errors.js';

/**
 * Normalizes a Turkish mobile number to E.164 (`+905XXXXXXXXX`).
 *
 * Accepts `+90`, `0090`, `90`, `0` or no prefix, with spaces, dots, dashes and
 * parentheses as separators.
 *
 * @throws {InvalidPhoneNumberError} for anything else, including landlines.
 */
export function normalizeTurkishPhone(input: string): string {
  if (typeof input !== 'string') throw new InvalidPhoneNumberError();
  const match = /^(?:\+90|0090|90|0)?(5\d{9})$/.exec(input.replace(/[\s().-]/g, ''));
  if (!match) throw new InvalidPhoneNumberError();
  return `+90${match[1]}`;
}
