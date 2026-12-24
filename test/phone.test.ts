import { describe, expect, it } from 'vitest';
import { InvalidPhoneNumberError, normalizeTurkishPhone } from '../src/index.js';

// All numbers in this suite are placeholders made of zeros.
describe('normalizeTurkishPhone', () => {
  it.each([
    '+905000000000',
    '00905000000000',
    '905000000000',
    '05000000000',
    '5000000000',
    '+90 500 000 00 00',
    '0 (500) 000-00-00',
    '0500.000.00.00',
    '  5000000000  ',
  ])('normalizes %j', (input) => {
    expect(normalizeTurkishPhone(input)).toBe('+905000000000');
  });

  it.each([
    '',
    'abc',
    '500000000', // too short
    '50000000000', // too long
    '02120000000', // landline
    '+15000000000', // other country
    '+9005000000000', // country code and trunk zero
    '5000000000x',
    '5000000000;5000000001',
    '٥٠٠٠٠٠٠٠٠٠', // non-ASCII digits
  ])('rejects %j', (input) => {
    expect(() => normalizeTurkishPhone(input)).toThrow(InvalidPhoneNumberError);
  });

  it('rejects non-strings and never echoes the input', () => {
    expect(() => normalizeTurkishPhone(5000000000 as never)).toThrow(InvalidPhoneNumberError);
    expect(() => normalizeTurkishPhone('12345')).toThrow(/^(?!.*12345)/);
  });
});
