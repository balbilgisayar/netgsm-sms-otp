import type { OtpStore } from './store.js';

const SWEEP_INTERVAL_MS = 60_000;

interface Entry {
  value: string;
  expiresAt: number;
}

/**
 * In-process store for development, tests and single-instance apps.
 * State is lost on restart and is not shared between processes.
 */
export class MemoryStore implements OtpStore {
  readonly #entries = new Map<string, Entry>();
  #nextSweep = 0;

  /** Number of entries held, including expired ones not yet swept. */
  get size(): number {
    return this.#entries.size;
  }

  async get(key: string): Promise<string | null> {
    return this.#live(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    this.#write(key, value, ttlMs);
  }

  async setIfAbsent(key: string, value: string, ttlMs: number) {
    const existing = this.#live(key);
    if (existing) return { created: false, ttlMs: existing.expiresAt - Date.now() };
    this.#write(key, value, ttlMs);
    return { created: true, ttlMs };
  }

  async increment(key: string, ttlMs: number) {
    const existing = this.#live(key);
    if (!existing) {
      this.#write(key, '1', ttlMs);
      return { count: 1, ttlMs };
    }
    const count = Number(existing.value) + 1;
    existing.value = String(count);
    return { count, ttlMs: existing.expiresAt - Date.now() };
  }

  async compareAndDelete(key: string, expected: string): Promise<boolean> {
    return this.#live(key)?.value === expected && this.#entries.delete(key);
  }

  #live(key: string): Entry | undefined {
    const entry = this.#entries.get(key);
    if (entry && entry.expiresAt <= Date.now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry;
  }

  #write(key: string, value: string, ttlMs: number): void {
    const now = Date.now();
    // Sweeping on writes bounds memory without a timer that would keep the process alive.
    if (now >= this.#nextSweep) {
      for (const [k, entry] of this.#entries) {
        if (entry.expiresAt <= now) this.#entries.delete(k);
      }
      this.#nextSweep = now + SWEEP_INTERVAL_MS;
    }
    this.#entries.set(key, { value, expiresAt: now + ttlMs });
  }
}
