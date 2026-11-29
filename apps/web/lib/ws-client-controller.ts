import {
  LIMITS,
  isCurrentGeneration,
  isQueueItemTerminal,
  transitionQueueItem,
  transitionWsConnection,
  wsCanSendAuthenticated,
  type ClientMessage,
  type QueueItemState,
  type WsConnectionState,
} from '@claude-code-mobile/shared';

export interface WsControllerOptions {
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  maxQueueSize?: number;
  unackedTimeoutMs?: number;
  generateKey?: () => string;
}

interface OutgoingQueueEntry {
  readonly idempotencyKey?: string;
  readonly message: ClientMessage;
  state: QueueItemState;
  attempts: number;
  sentAt?: number;
}

function defaultGenerateKey(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function attachIdempotencyKey(
  message: ClientMessage,
  generateKey: () => string
): { message: ClientMessage; idempotencyKey?: string } {
  if (message.type === 'input') {
    const key = message.idempotencyKey || generateKey();
    return { message: { ...message, idempotencyKey: key }, idempotencyKey: key };
  }
  if (message.type === 'start') {
    const key = message.idempotencyKey || generateKey();
    return { message: { ...message, idempotencyKey: key }, idempotencyKey: key };
  }
  return { message };
}

/**
 * Pure, DOM-free WebSocket lifecycle controller with monotonic socket generation guards,
 * canonical WsConnectionState transitions, bounded backoff, and idempotent in-flight recovery.
 */
export class WsClientController {
  private state: WsConnectionState = 'disconnected';
  private activeGeneration = 0;
  private reconnectAttempts = 0;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly maxQueueSize: number;
  private readonly unackedTimeoutMs: number;
  private readonly generateKey: () => string;
  private readonly queue: OutgoingQueueEntry[] = [];

  constructor(options: WsControllerOptions = {}) {
    this.reconnectDelayMs = Math.max(100, options.reconnectDelayMs ?? 3000);
    this.maxReconnectDelayMs = Math.max(this.reconnectDelayMs, options.maxReconnectDelayMs ?? 30_000);
    this.maxReconnectAttempts = Math.max(0, options.maxReconnectAttempts ?? 10);
    this.maxQueueSize = Math.max(
      1,
      Math.min(LIMITS.MAX_OFFLINE_QUEUE_ITEMS, options.maxQueueSize ?? LIMITS.MAX_OFFLINE_QUEUE_ITEMS)
    );
    this.unackedTimeoutMs = Math.max(1000, options.unackedTimeoutMs ?? 30_000);
    this.generateKey = options.generateKey ?? defaultGenerateKey;
  }

  get connectionState(): WsConnectionState {
    return this.state;
  }

  get generation(): number {
    return this.activeGeneration;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  get attempts(): number {
    return this.reconnectAttempts;
  }

  beginConnect(isReconnectTick = false): { generation: number; state: WsConnectionState } | null {
    const event = isReconnectTick && this.state === 'reconnecting' ? 'reconnect_tick' : 'connect';
    const next = transitionWsConnection(this.state, event);
    if (!next) {
      return null;
    }
    this.activeGeneration += 1;
    this.state = next;
    return { generation: this.activeGeneration, state: this.state };
  }

  onSocketOpen(generation: number): boolean {
    if (!isCurrentGeneration(this.activeGeneration, generation)) {
      return false;
    }
    const next = transitionWsConnection(this.state, 'socket_open');
    if (!next) return false;
    this.state = next;
    return true;
  }

  onServerConnected(
    generation: number,
    now: number = Date.now()
  ): { accepted: boolean; toFlush: ClientMessage[] } {
    if (!isCurrentGeneration(this.activeGeneration, generation)) {
      return { accepted: false, toFlush: [] };
    }
    const next = transitionWsConnection(this.state, 'auth_ok');
    if (!next) {
      return { accepted: false, toFlush: [] };
    }
    this.state = next;
    this.reconnectAttempts = 0;

    // Expire any stale unacked entries and recover stranded sending entries before flushing
    this.pruneExpiredSending(now);
    this.recoverInFlightEntries();

    const toFlush: ClientMessage[] = [];
    const remaining: OutgoingQueueEntry[] = [];

    for (const entry of this.queue) {
      if (isQueueItemTerminal(entry.state)) {
        continue;
      }
      if (entry.state === 'queued') {
        const nextItemState = transitionQueueItem(entry.state, 'dispatch');
        if (nextItemState) {
          entry.state = nextItemState;
          entry.attempts += 1;
          entry.sentAt = now;
          toFlush.push(entry.message);
          // Only retain keyed messages until server ack or error arrives
          if (entry.idempotencyKey) {
            remaining.push(entry);
          }
          continue;
        }
      }
      if (entry.state === 'sending' && entry.idempotencyKey) {
        remaining.push(entry);
      }
    }

    this.queue.length = 0;
    this.queue.push(...remaining);
    return { accepted: true, toFlush };
  }

  onServerAck(generation: number, idempotencyKey: string): boolean {
    if (!isCurrentGeneration(this.activeGeneration, generation)) {
      return false;
    }
    const idx = this.queue.findIndex((entry) => entry.idempotencyKey === idempotencyKey);
    if (idx === -1) {
      return false;
    }
    const entry = this.queue[idx];
    const next = transitionQueueItem(entry.state, 'ack');
    if (!next) {
      return false;
    }
    entry.state = next;
    if (isQueueItemTerminal(entry.state)) {
      this.queue.splice(idx, 1);
    }
    return true;
  }

  /**
   * Transition a server-rejected idempotent frame (`input` / `start`) to terminal `failed`
   * and remove it from the outgoing queue so it never clogs capacity or auto-replays on reconnect.
   */
  onServerError(generation: number, idempotencyKey?: string): boolean {
    if (!isCurrentGeneration(this.activeGeneration, generation)) {
      return false;
    }
    if (!idempotencyKey) {
      return false;
    }
    const idx = this.queue.findIndex((entry) => entry.idempotencyKey === idempotencyKey);
    if (idx === -1) {
      return false;
    }
    const entry = this.queue[idx];
    const next = transitionQueueItem(entry.state, 'nack_fatal');
    if (!next) {
      return false;
    }
    entry.state = next;
    if (isQueueItemTerminal(entry.state)) {
      this.queue.splice(idx, 1);
    }
    return true;
  }

  pruneExpiredSending(now: number = Date.now()): number {
    let pruned = 0;
    const retained: OutgoingQueueEntry[] = [];
    for (const entry of this.queue) {
      if (
        entry.state === 'sending' &&
        entry.sentAt !== undefined &&
        now - entry.sentAt >= this.unackedTimeoutMs
      ) {
        const failed = transitionQueueItem(entry.state, 'nack_fatal');
        if (failed) {
          entry.state = failed;
        }
        pruned += 1;
        continue;
      }
      if (!isQueueItemTerminal(entry.state)) {
        retained.push(entry);
      }
    }
    this.queue.length = 0;
    this.queue.push(...retained);
    return pruned;
  }

  onAuthFailed(generation: number): boolean {
    if (!isCurrentGeneration(this.activeGeneration, generation)) {
      return false;
    }
    const next = transitionWsConnection(this.state, 'auth_fail');
    if (next) {
      this.state = next;
    } else {
      this.state = 'disconnected';
    }
    this.reconnectAttempts = this.maxReconnectAttempts;
    return true;
  }

  onSocketClose(
    generation: number,
    closeCode: number
  ): {
    accepted: boolean;
    authFailed: boolean;
    shouldReconnect: boolean;
    delayMs: number;
    state: WsConnectionState;
  } {
    if (!isCurrentGeneration(this.activeGeneration, generation)) {
      return {
        accepted: false,
        authFailed: false,
        shouldReconnect: false,
        delayMs: 0,
        state: this.state,
      };
    }

    // Recover any in-flight messages back to queued so reconnect retries with SAME idempotencyKey
    this.recoverInFlightEntries();

    if (closeCode === 4001 || closeCode === 4003) {
      this.onAuthFailed(generation);
      return {
        accepted: true,
        authFailed: true,
        shouldReconnect: false,
        delayMs: 0,
        state: this.state,
      };
    }

    const next = transitionWsConnection(this.state, 'socket_close');
    if (next) {
      this.state = next;
    }

    if (this.reconnectAttempts < this.maxReconnectAttempts) {
      this.reconnectAttempts += 1;
      const exponent = Math.min(this.reconnectAttempts - 1, 5);
      const delayMs = Math.min(this.reconnectDelayMs * Math.pow(2, exponent), this.maxReconnectDelayMs);
      return {
        accepted: true,
        authFailed: false,
        shouldReconnect: true,
        delayMs,
        state: this.state,
      };
    }

    const terminal = transitionWsConnection(this.state, 'disconnect');
    if (terminal) {
      this.state = terminal;
    }
    return {
      accepted: true,
      authFailed: false,
      shouldReconnect: false,
      delayMs: 0,
      state: this.state,
    };
  }

  enqueueOrSend(
    rawMessage: ClientMessage,
    now: number = Date.now()
  ): {
    action: 'send-now' | 'queued' | 'dropped-full';
    message: ClientMessage;
    idempotencyKey?: string;
  } {
    this.pruneExpiredSending(now);
    const { message, idempotencyKey } = attachIdempotencyKey(rawMessage, this.generateKey);

    if (wsCanSendAuthenticated(this.state)) {
      if (idempotencyKey) {
        if (this.queue.length >= this.maxQueueSize) {
          return { action: 'dropped-full', message, idempotencyKey };
        }
        const dispatched = transitionQueueItem('queued', 'dispatch');
        if (dispatched) {
          this.queue.push({
            idempotencyKey,
            message,
            state: dispatched,
            attempts: 1,
            sentAt: now,
          });
        }
      }
      return { action: 'send-now', message, idempotencyKey };
    }

    if (this.queue.length >= this.maxQueueSize) {
      return { action: 'dropped-full', message, idempotencyKey };
    }

    this.queue.push({
      idempotencyKey,
      message,
      state: 'queued',
      attempts: 0,
    });
    return { action: 'queued', message, idempotencyKey };
  }

  disconnect(clearQueue = true): void {
    // Advance generation immediately so any in-flight socket's async onclose/onmessage is ignored
    this.activeGeneration += 1;
    this.reconnectAttempts = this.maxReconnectAttempts;
    const next = transitionWsConnection(this.state, 'disconnect');
    this.state = next ?? 'disconnected';
    if (clearQueue) {
      this.queue.length = 0;
    } else {
      this.recoverInFlightEntries();
    }
  }

  private recoverInFlightEntries(): void {
    const retained: OutgoingQueueEntry[] = [];
    for (const entry of this.queue) {
      if (entry.state === 'sending') {
        if (entry.attempts >= LIMITS.MAX_OFFLINE_RETRY_ATTEMPTS) {
          const failed = transitionQueueItem(entry.state, 'nack_fatal');
          if (failed) entry.state = failed;
          continue;
        }
        const recovered = transitionQueueItem(entry.state, 'recover_inflight');
        if (recovered) {
          entry.state = recovered;
          retained.push(entry);
        }
      } else if (entry.state === 'queued') {
        retained.push(entry);
      }
    }
    this.queue.length = 0;
    this.queue.push(...retained);
  }
}
