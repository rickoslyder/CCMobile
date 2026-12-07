import { LIMITS } from '@claude-code-mobile/shared';

export interface IdempotencyRecord {
  readonly sessionId: string;
  readonly expiresAt: number;
}

export type IdempotencyReservation =
  | { readonly status: 'hit'; readonly record: IdempotencyRecord }
  | { readonly status: 'in-flight'; readonly promise: Promise<IdempotencyRecord> }
  | {
      readonly status: 'acquired';
      commit(sessionId: string, now?: number): IdempotencyRecord;
      abort(error?: unknown): void;
    };

/**
 * Bounded, TTL-expiring idempotency deduplication store with synchronous in-flight
 * reservation. Call `begin(key)` synchronously BEFORE any `await` so concurrent
 * duplicate requests coalesce onto the first execution instead of double-executing.
 */
export class IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();
  private readonly inFlight = new Map<string, Promise<IdempotencyRecord>>();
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

  /**
   * Synchronously reserve an idempotency key BEFORE performing any async work:
   *  - 'hit': already completed and cached within TTL
   *  - 'in-flight': another concurrent call owns the key; await `promise` for its outcome
   *  - 'acquired': caller owns the key and MUST call `commit(sessionId)` or `abort(err)` in try/finally
   */
  begin(key: string, now: number = Date.now()): IdempotencyReservation {
    const existing = this.lookup(key, now);
    if (existing) {
      return { status: 'hit', record: existing };
    }

    const active = this.inFlight.get(key);
    if (active) {
      return { status: 'in-flight', promise: active };
    }

    if (this.inFlight.size >= this.maxEntries) {
      throw new Error('Too many concurrent in-flight idempotent requests');
    }

    let resolvePromise!: (record: IdempotencyRecord) => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<IdempotencyRecord>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // Prevent UnhandledPromiseRejection if abort() runs when no duplicate caller is awaiting
    promise.catch(() => {});

    this.inFlight.set(key, promise);
    let settled = false;

    return {
      status: 'acquired',
      commit: (sessionId: string, commitNow: number = Date.now()): IdempotencyRecord => {
        if (settled) {
          return this.lookup(key, commitNow) ?? { sessionId, expiresAt: commitNow + this.ttlMs };
        }
        settled = true;
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
        const rec = this.record(key, sessionId, commitNow);
        resolvePromise(rec);
        return rec;
      },
      abort: (error?: unknown): void => {
        if (settled) return;
        settled = true;
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
        const err =
          error instanceof Error
            ? error
            : new Error(typeof error === 'string' ? error : 'Idempotent operation aborted');
        rejectPromise(err);
      },
    };
  }

  record(key: string, sessionId: string, now: number = Date.now()): IdempotencyRecord {
    this.pruneExpired(now);
    if (this.records.has(key)) {
      this.records.delete(key);
    }
    while (this.records.size >= this.maxEntries) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey === undefined) break;
      this.records.delete(oldestKey);
    }
    const rec: IdempotencyRecord = {
      sessionId,
      expiresAt: now + this.ttlMs,
    };
    this.records.set(key, rec);
    return rec;
  }

  get size(): number {
    return this.records.size;
  }

  get inFlightSize(): number {
    return this.inFlight.size;
  }

  clear(): void {
    this.records.clear();
    this.inFlight.clear();
  }
}
