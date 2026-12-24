import { describe, expect, it, vi } from 'vitest';

const randomInt = vi.hoisted(() => vi.fn());
vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  randomInt.mockImplementation(actual.randomInt);
  return { ...actual, randomInt };
});

import { digestsEqual, generateOtp, hmac } from '../src/crypto.js';

describe('generateOtp', () => {
  it('defaults to 6 digits', () => {
    for (let i = 0; i < 500; i++) expect(generateOtp()).toMatch(/^\d{6}$/);
  });

  it.each([4, 8, 10])('supports length %i', (length) => {
    expect(generateOtp(length)).toMatch(new RegExp(`^\\d{${length}}$`));
  });

  it('draws from the full range with crypto.randomInt and keeps leading zeros', () => {
    randomInt.mockReturnValueOnce(42);
    expect(generateOtp(6)).toBe('000042');
    expect(randomInt).toHaveBeenLastCalledWith(0, 1_000_000);
  });

  it.each([3, 11, 6.5, NaN])('rejects length %d', (length) => {
    expect(() => generateOtp(length)).toThrow(RangeError);
  });
});

describe('hmac', () => {
  it('depends on the secret and on part boundaries', () => {
    expect(hmac('s', 'a', 'b')).toMatch(/^[0-9a-f]{64}$/);
    expect(hmac('s', 'a', 'b')).toBe(hmac('s', 'a', 'b'));
    expect(hmac('s', 'a', 'b')).not.toBe(hmac('t', 'a', 'b'));
    expect(hmac('s', 'a', 'b')).not.toBe(hmac('s', 'ab', ''));
  });

  it('compares digests, tolerating different lengths', () => {
    expect(digestsEqual('ab', 'ab')).toBe(true);
    expect(digestsEqual('ab', 'ac')).toBe(false);
    expect(digestsEqual('ab', 'abab')).toBe(false);
  });
});
