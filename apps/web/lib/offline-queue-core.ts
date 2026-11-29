import {
  LIMITS,
  isQueueItemTerminal,
  transitionQueueItem,
  type ClientMessage,
  type QueueItemState,
} from '@claude-code-mobile/shared';

export interface StoredQueueEntry {
  id: string;
  idempotencyKey: string;
  message: ClientMessage;
  timestamp: number;
  attempts: number;
  status: QueueItemState;
}

export interface OfflineQueueStoreAdapter {
  add(entry: StoredQueueEntry): Promise<void>;
  put(entry: StoredQueueEntry): Promise<void>;
  get(id: string): Promise<StoredQueueEntry | undefined>;
  delete(id: string): Promise<void>;
  getAllOrdered(): Promise<StoredQueueEntry[]>;
  count(): Promise<number>;
  clear(): Promise<void>;
}

export interface SyncSummary {
  attempted: number;
  acked: number;
  retried: number;
  failed: number;
}

function defaultUuid(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `oq-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function withIdempotencyKey(message: ClientMessage, key: string): ClientMessage {
  if (message.type === 'input') {
    return { ...message, idempotencyKey: message.idempotencyKey || key };
  }
  if (message.type === 'start') {
    return { ...message, idempotencyKey: message.idempotencyKey || key };
  }
  return message;
}

/**
 * Pure, storage-agnostic offline queue engine with:
 *   - Canonical QueueItemState transitions (`queued -> sending -> acked | failed`)
 *   - Synchronous single-flight mutex preventing duplicate concurrent flushes
 *   - Crash/disconnect recovery for entries stranded in `sending` state
 *   - Bounded queue capacity and retry ceiling
 *   - Stable per-entry idempotency keys across retries
 */
export class OfflineQueueEngine {
  private readonly store: OfflineQueueStoreAdapter;
  private readonly maxItems: number;
  private readonly maxAttempts: number;
  private readonly generateId: () => string;
  private activeSync: Promise<SyncSummary> | null = null;

  constructor(
    store: OfflineQueueStoreAdapter,
    options: {
      maxItems?: number;
      maxAttempts?: number;
      generateId?: () => string;
    } = {}
  ) {
    this.store = store;
    this.maxItems = Math.max(
      1,
      Math.min(LIMITS.MAX_OFFLINE_QUEUE_ITEMS, options.maxItems ?? LIMITS.MAX_OFFLINE_QUEUE_ITEMS)
    );
    this.maxAttempts = Math.max(
      1,
      Math.min(
        LIMITS.MAX_OFFLINE_RETRY_ATTEMPTS,
        options.maxAttempts ?? LIMITS.MAX_OFFLINE_RETRY_ATTEMPTS
      )
    );
    this.generateId = options.generateId ?? defaultUuid;
  }

  get isSyncing(): boolean {
    return this.activeSync !== null;
  }

  private async pruneExcessFailedEntries(): Promise<number> {
    const all = await this.store.getAllOrdered();
    const failedEntries = all.filter((entry) => entry.status === 'failed');
    if (failedEntries.length <= this.maxItems) {
      return 0;
    }
    const excess = failedEntries.length - this.maxItems;
    for (let i = 0; i < excess; i += 1) {
      await this.store.delete(failedEntries[i].id);
    }
    return excess;
  }

  async enqueue(message: ClientMessage, now: number = Date.now()): Promise<string> {
    const activeCount = await this.count();
    if (activeCount >= this.maxItems) {
      throw new Error(`Offline queue is full (max ${this.maxItems} messages)`);
    }

    const id = this.generateId();
    const stampedMessage = withIdempotencyKey(message, id);
    const idempotencyKey =
      stampedMessage.type === 'input' || stampedMessage.type === 'start'
        ? stampedMessage.idempotencyKey || id
        : id;

    const entry: StoredQueueEntry = {
      id,
      idempotencyKey,
      message: stampedMessage,
      timestamp: now,
      attempts: 0,
      status: 'queued',
    };

    await this.store.add(entry);
    await this.pruneExcessFailedEntries();
    return id;
  }

  async recoverInFlight(): Promise<number> {
    const all = await this.store.getAllOrdered();
    let recovered = 0;

    for (const entry of all) {
      if (entry.status !== 'sending') continue;

      if (entry.attempts >= this.maxAttempts) {
        const failed = transitionQueueItem(entry.status, 'nack_fatal');
        if (failed) {
          entry.status = failed;
          await this.store.put(entry);
        }
        continue;
      }

      const next = transitionQueueItem(entry.status, 'recover_inflight');
      if (next) {
        entry.status = next;
        await this.store.put(entry);
        recovered += 1;
      }
    }

    await this.pruneExcessFailedEntries();
    return recovered;
  }

  async getQueuedMessages(): Promise<StoredQueueEntry[]> {
    const all = await this.store.getAllOrdered();
    return all.filter((entry) => entry.status === 'queued');
  }

  async getFailedMessages(): Promise<StoredQueueEntry[]> {
    const all = await this.store.getAllOrdered();
    return all.filter((entry) => entry.status === 'failed');
  }

  async dismissFailed(id?: string): Promise<number> {
    if (id !== undefined) {
      const existing = await this.store.get(id);
      if (existing && existing.status === 'failed') {
        await this.store.delete(id);
        return 1;
      }
      return 0;
    }
    const failed = await this.getFailedMessages();
    for (const entry of failed) {
      await this.store.delete(entry.id);
    }
    return failed.length;
  }

  async retryFailed(id: string): Promise<boolean> {
    const existing = await this.store.get(id);
    if (!existing || existing.status !== 'failed') {
      return false;
    }
    const activeCount = await this.count();
    if (activeCount >= this.maxItems) {
      throw new Error(`Offline queue is full (max ${this.maxItems} messages)`);
    }
    await this.store.put({
      ...existing,
      attempts: 0,
      status: 'queued',
    });
    return true;
  }

  async sync(sendFn: (message: ClientMessage) => Promise<boolean>): Promise<SyncSummary> {
    if (this.activeSync) {
      return this.activeSync;
    }

    const run = this.doSync(sendFn);
    this.activeSync = run;
    try {
      return await run;
    } finally {
      if (this.activeSync === run) {
        this.activeSync = null;
      }
    }
  }

  private async doSync(sendFn: (message: ClientMessage) => Promise<boolean>): Promise<SyncSummary> {
    const summary: SyncSummary = { attempted: 0, acked: 0, retried: 0, failed: 0 };

    await this.recoverInFlight();
    const pending = await this.getQueuedMessages();

    for (const entry of pending) {
      const sendingState = transitionQueueItem(entry.status, 'dispatch');
      if (!sendingState) continue;

      entry.status = sendingState;
      entry.attempts += 1;
      await this.store.put(entry);
      summary.attempted += 1;

      let ok = false;
      try {
        ok = await sendFn(entry.message);
      } catch {
        ok = false;
      }

      if (ok) {
        const acked = transitionQueueItem(entry.status, 'ack');
        if (acked) {
          entry.status = acked;
          await this.store.delete(entry.id);
          summary.acked += 1;
        }
      } else if (entry.attempts >= this.maxAttempts) {
        const failed = transitionQueueItem(entry.status, 'nack_fatal');
        if (failed) {
          entry.status = failed;
          await this.store.put(entry);
          summary.failed += 1;
        }
      } else {
        const requeued = transitionQueueItem(entry.status, 'nack_retry');
        if (requeued) {
          entry.status = requeued;
          await this.store.put(entry);
          summary.retried += 1;
        }
      }
    }

    if (summary.failed > 0) {
      await this.pruneExcessFailedEntries();
    }
    return summary;
  }

  /**
   * Count active (non-terminal) entries only — terminal 'failed'/'acked' entries
   * never lock out active queue capacity.
   */
  async count(): Promise<number> {
    const all = await this.store.getAllOrdered();
    let active = 0;
    for (const entry of all) {
      if (!isQueueItemTerminal(entry.status)) {
        active += 1;
      }
    }
    return active;
  }

  async countAll(): Promise<number> {
    return this.store.count();
  }

  async clear(): Promise<void> {
    await this.store.clear();
  }
}
