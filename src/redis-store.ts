import type { OtpStore } from './store.js';

/** The one capability `RedisStore` needs: run a raw command, e.g. `['GET', 'key']`. */
export interface RedisAdapter {
  command(args: string[]): Promise<unknown>;
}

/** Adapts an `ioredis` client. */
export function fromIoRedis(client: {
  call(command: string, args: string[]): Promise<unknown>;
}): RedisAdapter {
  return { command: ([name = '', ...args]) => client.call(name, args) };
}

/** Adapts a `redis` (node-redis) client. The client must already be connected. */
export function fromNodeRedis(client: {
  sendCommand(args: string[]): Promise<unknown>;
}): RedisAdapter {
  return { command: (args) => client.sendCommand(args) };
}

const INCREMENT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}`;

const COMPARE_AND_DELETE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

/**
 * Redis-backed store for multi-instance deployments. Every operation touches a
 * single key, so it works on Redis Cluster given a cluster-aware adapter.
 */
export class RedisStore implements OtpStore {
  readonly #redis: RedisAdapter;

  constructor(redis: RedisAdapter) {
    this.#redis = redis;
  }

  async get(key: string): Promise<string | null> {
    const value = await this.#redis.command(['GET', key]);
    return value == null ? null : String(value);
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    await this.#redis.command(['SET', key, value, 'PX', String(ttlMs)]);
  }

  async setIfAbsent(key: string, value: string, ttlMs: number) {
    const reply = await this.#redis.command(['SET', key, value, 'PX', String(ttlMs), 'NX']);
    if (reply != null) return { created: true, ttlMs };
    const left = Number(await this.#redis.command(['PTTL', key]));
    // Negative means the key expired between the two commands.
    return { created: false, ttlMs: Math.max(0, left) };
  }

  async increment(key: string, ttlMs: number) {
    const reply = await this.#redis.command(['EVAL', INCREMENT, '1', key, String(ttlMs)]);
    const [count, left] = reply as [unknown, unknown];
    return { count: Number(count), ttlMs: Number(left) };
  }

  async compareAndDelete(key: string, expected: string): Promise<boolean> {
    return Number(await this.#redis.command(['EVAL', COMPARE_AND_DELETE, '1', key, expected])) === 1;
  }
}
