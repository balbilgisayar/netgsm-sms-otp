import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { createClient } from 'redis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  fromIoRedis,
  fromNodeRedis,
  MemoryStore,
  OtpService,
  RedisStore,
  type OtpStore,
} from '../src/index.js';

function storeContract(getStore: () => OtpStore) {
  const key = () => `test:${randomUUID()}`;

  it('gets, sets and expires values', async () => {
    const store = getStore();
    const k = key();
    expect(await store.get(k)).toBeNull();
    await store.set(k, 'a', 5000);
    await store.set(k, 'b', 60);
    expect(await store.get(k)).toBe('b');
    await sleep(100);
    expect(await store.get(k)).toBeNull();
  });

  it('setIfAbsent has one winner and reports the time left', async () => {
    const store = getStore();
    const k = key();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => store.setIfAbsent(k, String(i), 5000)),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    for (const { ttlMs } of results) {
      expect(ttlMs).toBeGreaterThan(4000);
      expect(ttlMs).toBeLessThanOrEqual(5000);
    }
  });

  it('increments atomically without extending the TTL', async () => {
    const store = getStore();
    const k = key();
    const results = await Promise.all(Array.from({ length: 20 }, () => store.increment(k, 150)));
    expect(results.map((r) => r.count).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    const later = await store.increment(k, 60_000);
    expect(later.ttlMs).toBeLessThanOrEqual(150);
    await sleep(200);
    expect((await store.increment(k, 1000)).count).toBe(1);
  });

  it('compareAndDelete removes only a matching value, once', async () => {
    const store = getStore();
    const k = key();
    await store.set(k, 'a', 5000);
    expect(await store.compareAndDelete(k, 'b')).toBe(false);
    expect(await store.get(k)).toBe('a');
    const results = await Promise.all([1, 2, 3].map(() => store.compareAndDelete(k, 'a')));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.compareAndDelete(k, 'a')).toBe(false);
  });

  it('supports a full OTP round trip', async () => {
    let text = '';
    const otp = new OtpService({
      sms: { send: async (_phone, message) => ((text = message), {}) },
      store: getStore(),
      secret: 'test-secret-'.repeat(4),
      keyPrefix: key(),
      message: ({ code }) => code,
    });
    expect((await otp.send('5000000000')).ok).toBe(true);
    const results = await Promise.all([1, 2, 3].map(() => otp.verify('5000000000', text)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });
}

describe('MemoryStore', () => {
  const store = new MemoryStore();
  storeContract(() => store);

  afterEach(() => void vi.useRealTimers());

  it('sweeps expired entries on later writes', async () => {
    vi.useFakeTimers();
    const memory = new MemoryStore();
    await memory.set('first', '1', 1000);
    await memory.set('second', '1', 1000);
    vi.advanceTimersByTime(61_000);
    await memory.set('third', '1', 1000);
    expect(memory.size).toBe(1);
  });
});

describe('RedisStore commands', () => {
  it('sends the expected commands through the adapter', async () => {
    const command = vi.fn<(args: string[]) => Promise<unknown>>();
    const store = new RedisStore({ command });

    command.mockResolvedValueOnce('OK');
    await store.set('k', 'v', 1000);
    expect(command).toHaveBeenLastCalledWith(['SET', 'k', 'v', 'PX', '1000']);

    command.mockResolvedValueOnce('OK');
    expect(await store.setIfAbsent('k', 'v', 1000)).toEqual({ created: true, ttlMs: 1000 });
    expect(command).toHaveBeenLastCalledWith(['SET', 'k', 'v', 'PX', '1000', 'NX']);

    command.mockResolvedValueOnce(null).mockResolvedValueOnce(-2);
    expect(await store.setIfAbsent('k', 'v', 1000)).toEqual({ created: false, ttlMs: 0 });

    command.mockResolvedValueOnce([3, 500]);
    expect(await store.increment('k', 1000)).toEqual({ count: 3, ttlMs: 500 });

    command.mockResolvedValueOnce(0);
    expect(await store.compareAndDelete('k', 'v')).toBe(false);
  });

  it('propagates connection errors instead of failing open', async () => {
    const store = new RedisStore({ command: async () => Promise.reject(new Error('down')) });
    await expect(store.get('k')).rejects.toThrow('down');
  });
});

const redisUrl = process.env.REDIS_URL;

describe.skipIf(!redisUrl)('RedisStore against a real server (ioredis)', () => {
  let client: Redis;
  beforeAll(() => void (client = new Redis(redisUrl!)));
  afterAll(() => client.quit());
  storeContract(() => new RedisStore(fromIoRedis(client)));
});

describe.skipIf(!redisUrl)('RedisStore against a real server (node-redis)', () => {
  const client = createClient({ url: redisUrl ?? '' });
  beforeAll(async () => void (await client.connect()));
  afterAll(() => client.close());
  storeContract(() => new RedisStore(fromNodeRedis(client)));
});
