import { LIMITS } from '@claude-code-mobile/shared';

interface IdempotencyRecord {
  readonly sessionId: string;
  readonly expiresAt: number;
}

/**
 * Bounded, TTL-expiring idempotency deduplication store.
 * Prevents reconnect retries with the same idempotencyKey from double-executing prompts.
 */
export class IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(
    maxEntries: number = LIMITS.MAX_IDEMPOTENCY_KEYS,
    ttlMs: number = LIMITS.IDEMPOTENCY_TTL_MS
  ) {
    this.maxEntries = Math.max(1, maxEntries);
    this.ttlMs = Math.max(1000, ttlMs);
  }

  private pruneExpired(now: number): void {
    for (const [key, rec] of this.records) {
      if (rec.expiresAt <= now) {
        this.records.delete(key);
      }
    }
  }

  lookup(key: string, now: number = Date.now()): IdempotencyRecord | null {
    const existing = this.records.get(key);
    if (!existing) return null;
    if (existing.expiresAt <= now) {
      this.records.delete(key);
      return null;
    }
    return existing;
  }

  record(key: string, sessionId: string, now: number = Date.now()): void {
    this.pruneExpired(now);
    if (this.records.has(key)) {
      this.records.delete(key);
    }
    while (this.records.size >= this.maxEntries) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey === undefined) break;
      this.records.delete(oldestKey);
    }
    this.records.set(key, {
      sessionId,
      expiresAt: now + this.ttlMs,
    });
  }

  get size(): number {
    return this.records.size;
  }

  clear(): void {
    this.records.clear();
  }
}
