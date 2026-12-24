/**
 * Storage used by `OtpService`.
 *
 * Every method must be atomic with respect to other callers of the same
 * backend: attempt limits and single use depend on it. TTLs are in
 * milliseconds, and an expired key must behave exactly like a missing one.
 */
export interface OtpStore {
  get(key: string): Promise<string | null>;
  /** Writes `value`, replacing any existing value and TTL. */
  set(key: string, value: string, ttlMs: number): Promise<void>;
  /** Writes only if `key` is missing. `ttlMs` in the result is the time left on the key. */
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<{ created: boolean; ttlMs: number }>;
  /** Adds 1, starting from 0. The TTL is set when the counter is created and never extended. */
  increment(key: string, ttlMs: number): Promise<{ count: number; ttlMs: number }>;
  /** Deletes `key` only if it holds `expected`; returns whether it did. */
  compareAndDelete(key: string, expected: string): Promise<boolean>;
}
