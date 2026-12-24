import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InvalidPhoneNumberError,
  MemoryStore,
  NetgsmSmsClient,
  OtpService,
  SmsSendError,
  type HttpTransport,
  type MessageContext,
  type OtpServiceOptions,
  type SmsSender,
} from '../src/index.js';

const PHONE = '+905000000000';
const OTHER_PHONE = '+905000000001';

function setup(options: Partial<OtpServiceOptions> = {}) {
  const store = new MemoryStore();
  const sms = { send: vi.fn<SmsSender['send']>().mockResolvedValue({ id: 'job-1' }) };
  const message = vi.fn(({ code }: MessageContext) => code);
  const otp = new OtpService({ sms, store, message, secret: 'test-secret-'.repeat(4), ...options });
  const lastCode = () => message.mock.lastCall![0].code;
  /** A code of the same length that is guaranteed to be wrong. */
  const wrongCode = () => lastCode().replace(/^\d/, (d) => String((Number(d) + 1) % 10));
  return { otp, store, sms, message, lastCode, wrongCode };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const advance = (seconds: number) => vi.advanceTimersByTime(seconds * 1000);

describe('sending and verifying', () => {
  it('verifies the code once, across phone formats', async () => {
    const { otp, sms, lastCode } = setup();
    const sent = await otp.send('0500 000 00 00');
    expect(sent).toEqual({
      ok: true,
      phone: PHONE,
      expiresAt: new Date(Date.now() + 180_000),
      messageId: 'job-1',
    });
    expect(lastCode()).toMatch(/^\d{6}$/);
    expect(sms.send).toHaveBeenCalledWith(PHONE, lastCode());

    expect(await otp.verify('5000000000', ` ${lastCode()} `)).toEqual({ ok: true, phone: PHONE });
    expect(await otp.verify(PHONE, lastCode())).toEqual({ ok: false, reason: 'no_active_code' });
  });

  it('never returns the code to the caller', async () => {
    const { otp, lastCode } = setup({ length: 10 });
    expect(JSON.stringify(await otp.send(PHONE))).not.toContain(lastCode());
  });

  it('stores neither the code nor the phone number', async () => {
    const { otp, store, lastCode } = setup({ length: 10 });
    const calls = [vi.spyOn(store, 'set'), vi.spyOn(store, 'setIfAbsent'), vi.spyOn(store, 'increment')];
    await otp.send(PHONE);
    const written = JSON.stringify(calls.map((spy) => spy.mock.calls));
    expect(written).toContain('hash');
    expect(written).not.toContain(lastCode());
    expect(written).not.toContain('5000000000');
  });

  it('uses a fresh salt for every code', async () => {
    const { otp, store } = setup();
    const set = vi.spyOn(store, 'set');
    await otp.send(PHONE);
    await otp.send(OTHER_PHONE);
    const salts = set.mock.calls.map(([, value]) => JSON.parse(value).salt);
    expect(salts[0]).toMatch(/^[0-9a-f]{32}$/);
    expect(salts[0]).not.toBe(salts[1]);
  });

  it('does not accept a code under another secret, phone or purpose', async () => {
    const { otp, store, lastCode } = setup();
    await otp.send(PHONE, { purpose: 'login' });
    const none = { ok: false, reason: 'no_active_code' };
    expect(await otp.verify(OTHER_PHONE, lastCode(), { purpose: 'login' })).toEqual(none);
    expect(await otp.verify(PHONE, lastCode(), { purpose: 'reset' })).toEqual(none);
    expect(await otp.verify(PHONE, lastCode())).toEqual(none);
    const otherSecret = setup({ store, secret: 'other-secret-'.repeat(4) }).otp;
    expect(await otherSecret.verify(PHONE, lastCode(), { purpose: 'login' })).toEqual(none);
    expect((await otp.verify(PHONE, lastCode(), { purpose: 'login' })).ok).toBe(true);
  });

  it('replaces the previous code on resend', async () => {
    const { otp, lastCode } = setup({ length: 10 });
    await otp.send(PHONE);
    const first = lastCode();
    advance(60);
    await otp.send(PHONE);
    expect(await otp.verify(PHONE, first)).toMatchObject({ reason: 'invalid_code' });
    expect((await otp.verify(PHONE, lastCode())).ok).toBe(true);
  });

  it('rejects invalid phone numbers', async () => {
    const { otp, sms } = setup();
    await expect(otp.send('123')).rejects.toThrow(InvalidPhoneNumberError);
    await expect(otp.verify('123', '000000')).rejects.toThrow(InvalidPhoneNumberError);
    expect(sms.send).not.toHaveBeenCalled();
  });

  it.each([
    [180, 'It expires in 3 minutes.'],
    [60, 'It expires in 1 minute.'],
    [90, 'It expires in 90 seconds.'],
  ])('describes a %i second lifetime in the default message', async (ttlSeconds, text) => {
    const sms = { send: vi.fn<SmsSender['send']>().mockResolvedValue({}) };
    const otp = new OtpService({ sms, store: new MemoryStore(), secret: 'x'.repeat(32), ttlSeconds });
    await otp.send(PHONE);
    expect(sms.send.mock.calls[0]![1]).toMatch(/code is \d{6}\./);
    expect(sms.send.mock.calls[0]![1]).toContain(text);
  });
});

describe('expiration', () => {
  it('accepts a code until its TTL and not after', async () => {
    const { otp, lastCode } = setup();
    await otp.send(PHONE);
    advance(179);
    expect((await otp.verify(PHONE, lastCode())).ok).toBe(true);

    await otp.send(PHONE);
    advance(180);
    expect(await otp.verify(PHONE, lastCode())).toEqual({ ok: false, reason: 'no_active_code' });
  });

  it('checks expiry itself, even if the store returns a stale record', async () => {
    const { otp, store, lastCode } = setup({ ttlSeconds: 30 });
    const set = vi.spyOn(store, 'set');
    await otp.send(PHONE);
    advance(30);
    vi.spyOn(store, 'get').mockResolvedValue(set.mock.calls[0]![1]);
    expect(await otp.verify(PHONE, lastCode())).toEqual({ ok: false, reason: 'no_active_code' });
  });
});

describe('attempt limit', () => {
  it('locks the code after 5 wrong attempts, even for the right code', async () => {
    const { otp, lastCode, wrongCode } = setup();
    await otp.send(PHONE);
    for (const remainingAttempts of [4, 3, 2, 1]) {
      expect(await otp.verify(PHONE, wrongCode())).toEqual({
        ok: false, reason: 'invalid_code', remainingAttempts,
      });
    }
    const locked = { ok: false, reason: 'too_many_attempts' };
    expect(await otp.verify(PHONE, wrongCode())).toEqual(locked);
    expect(await otp.verify(PHONE, lastCode())).toEqual(locked);

    advance(60);
    await otp.send(PHONE);
    expect((await otp.verify(PHONE, lastCode())).ok).toBe(true);
  });

  it('accepts the right code on the last attempt', async () => {
    const { otp, lastCode, wrongCode } = setup({ maxAttempts: 2 });
    await otp.send(PHONE);
    await otp.verify(PHONE, wrongCode());
    expect((await otp.verify(PHONE, lastCode())).ok).toBe(true);
  });

  it('holds under concurrent guesses', async () => {
    const { otp, wrongCode } = setup();
    await otp.send(PHONE);
    const results = await Promise.all(Array.from({ length: 50 }, () => otp.verify(PHONE, wrongCode())));
    expect(results.filter((r) => !r.ok && r.reason === 'invalid_code')).toHaveLength(4);
  });

  it('treats malformed codes as wrong', async () => {
    const { otp } = setup({ maxAttempts: 10 });
    await otp.send(PHONE);
    for (const code of ['', 'abcdef', undefined, null, {}]) {
      expect(await otp.verify(PHONE, code as string)).toMatchObject({ reason: 'invalid_code' });
    }
  });
});

describe('cooldown and rate limit', () => {
  it('blocks a resend during the cooldown, across purposes', async () => {
    const { otp, sms } = setup();
    await otp.send(PHONE);
    advance(20);
    expect(await otp.send(PHONE, { purpose: 'reset' })).toEqual({
      ok: false, reason: 'cooldown', retryAfterSeconds: 40,
    });
    expect((await otp.send(OTHER_PHONE)).ok).toBe(true);
    advance(40);
    expect((await otp.send(PHONE)).ok).toBe(true);
    expect(sms.send).toHaveBeenCalledTimes(3);
  });

  it('sends one message for concurrent requests', async () => {
    const { otp, sms } = setup();
    const results = await Promise.all(Array.from({ length: 10 }, () => otp.send(PHONE)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(sms.send).toHaveBeenCalledTimes(1);
  });

  it('limits messages per phone per window', async () => {
    const { otp, sms } = setup({ rateLimit: { max: 2, windowSeconds: 600 } });
    await otp.send(PHONE);
    advance(60);
    await otp.send(PHONE);
    advance(60);
    const limited = { ok: false, reason: 'rate_limited', retryAfterSeconds: 480 };
    expect(await otp.send(PHONE)).toEqual(limited);
    expect(await otp.send(PHONE)).toEqual(limited); // not masked by a cooldown
    expect((await otp.send(OTHER_PHONE)).ok).toBe(true);
    advance(480);
    expect((await otp.send(PHONE)).ok).toBe(true);
    expect(sms.send).toHaveBeenCalledTimes(4);
  });

  it('allows the cooldown to be disabled', async () => {
    const { otp } = setup({ resendCooldownSeconds: 0 });
    expect((await otp.send(PHONE)).ok).toBe(true);
    expect((await otp.send(PHONE)).ok).toBe(true);
  });
});

describe('delivery failures', () => {
  it('drops the code and cooldown after a definite failure', async () => {
    const { otp, sms, lastCode } = setup();
    sms.send.mockRejectedValueOnce(new SmsSendError('rejected', { mayHaveBeenSent: false }));
    await expect(otp.send(PHONE)).rejects.toThrow('rejected');
    expect(await otp.verify(PHONE, lastCode())).toMatchObject({ reason: 'no_active_code' });
    expect((await otp.send(PHONE)).ok).toBe(true);
  });

  it.each([new SmsSendError('timeout', { mayHaveBeenSent: true }), new Error('timeout')])(
    'keeps the code and cooldown when the SMS may still arrive (%o)',
    async (error) => {
      const { otp, sms, lastCode } = setup();
      sms.send.mockRejectedValueOnce(error);
      await expect(otp.send(PHONE)).rejects.toBe(error);
      expect(await otp.send(PHONE)).toMatchObject({ reason: 'cooldown' });
      expect((await otp.verify(PHONE, lastCode())).ok).toBe(true);
    },
  );

  it('counts failed sends towards the rate limit', async () => {
    const { otp, sms } = setup({ rateLimit: { max: 1, windowSeconds: 600 } });
    sms.send.mockRejectedValueOnce(new SmsSendError('rejected', { mayHaveBeenSent: false }));
    await expect(otp.send(PHONE)).rejects.toThrow();
    expect(await otp.send(PHONE)).toMatchObject({ reason: 'rate_limited' });
  });

  it('works end to end with NetgsmSmsClient and a mocked transport', async () => {
    const transport = vi.fn<HttpTransport>().mockResolvedValue({
      status: 200,
      body: '{"code":"00","jobid":"job-9"}',
    });
    const sms = new NetgsmSmsClient({ username: 'u', password: 'p', header: 'TESTHEADER', transport });
    const { otp, lastCode } = setup({ sms });
    expect(await otp.send(PHONE)).toMatchObject({ ok: true, messageId: 'job-9' });
    expect(JSON.parse(transport.mock.calls[0]![0].body).messages).toEqual([
      { msg: lastCode(), no: '5000000000' },
    ]);
  });
});

describe('options', () => {
  it.each([
    { secret: 'short' },
    { length: 3 },
    { ttlSeconds: 0 },
    { maxAttempts: 0 },
    { resendCooldownSeconds: -1 },
    { rateLimit: { max: 0, windowSeconds: 1 } },
    { rateLimit: { max: 1, windowSeconds: 0.5 } },
  ])('rejects %o', (options) => {
    expect(() => setup(options)).toThrow();
  });
});
