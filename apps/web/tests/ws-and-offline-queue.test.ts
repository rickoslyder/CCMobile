import test from 'node:test';
import assert from 'node:assert/strict';
import type { ClientMessage } from '@claude-code-mobile/shared';
import { WsClientController } from '../lib/ws-client-controller';
import {
  OfflineQueueEngine,
  type OfflineQueueStoreAdapter,
  type StoredQueueEntry,
} from '../lib/offline-queue-core';

class InMemoryOfflineStore implements OfflineQueueStoreAdapter {
  readonly map = new Map<string, StoredQueueEntry>();

  async add(entry: StoredQueueEntry): Promise<void> {
    if (this.map.has(entry.id)) throw new Error('Duplicate key');
    this.map.set(entry.id, { ...entry });
  }
  async put(entry: StoredQueueEntry): Promise<void> {
    this.map.set(entry.id, { ...entry });
  }
  async get(id: string): Promise<StoredQueueEntry | undefined> {
    const found = this.map.get(id);
    return found ? { ...found } : undefined;
  }
  async delete(id: string): Promise<void> {
    this.map.delete(id);
  }
  async getAllOrdered(): Promise<StoredQueueEntry[]> {
    return Array.from(this.map.values())
      .sort((a, b) => a.timestamp - b.timestamp)
      .map((e) => ({ ...e }));
  }
  async count(): Promise<number> {
    return this.map.size;
  }
  async clear(): Promise<void> {
    this.map.clear();
  }
}

test('WsClientController enforces generation guards, bounded backoff, auth fail-stop, and idempotent in-flight recovery', () => {
  let keyCounter = 0;
  const ctrl = new WsClientController({
    reconnectDelayMs: 500,
    maxReconnectDelayMs: 4000,
    maxReconnectAttempts: 3,
    maxQueueSize: 3,
    generateKey: () => `idem-${++keyCounter}`,
  });

  // Queue while disconnected
  const q1 = ctrl.enqueueOrSend({ type: 'input', sessionId: 's1', content: 'prompt-1' });
  assert.equal(q1.action, 'queued');
  assert.equal(q1.idempotencyKey, 'idem-1');

  // Begin connect (gen 1)
  const c1 = ctrl.beginConnect();
  assert.ok(c1);
  assert.equal(c1.generation, 1);
  assert.equal(c1.state, 'connecting');
  assert.equal(ctrl.onSocketOpen(1), true);
  assert.equal(ctrl.connectionState, 'authenticating');

  // Connected handshake flushes prompt-1 with idempotency key
  const connected = ctrl.onServerConnected(1);
  assert.equal(connected.accepted, true);
  assert.equal(connected.toFlush.length, 1);
  assert.equal(ctrl.connectionState, 'connected');
  assert.equal(ctrl.queuedCount, 1); // retained in-flight until ack

  // Drop before ack -> transitions to reconnecting and recovers prompt-1 back to queued
  const close1 = ctrl.onSocketClose(1, 1006);
  assert.equal(close1.accepted, true);
  assert.equal(close1.shouldReconnect, true);
  assert.equal(close1.delayMs, 500);
  assert.equal(ctrl.connectionState, 'reconnecting');

  // Reconnect (gen 2)
  const c2 = ctrl.beginConnect(true);
  assert.ok(c2);
  assert.equal(c2.generation, 2);
  assert.equal(ctrl.onSocketOpen(2), true);

  // STALE gen 1 events MUST be completely ignored
  assert.equal(ctrl.onSocketClose(1, 1006).accepted, false);
  assert.equal(ctrl.onServerConnected(1).accepted, false);
  assert.equal(ctrl.onAuthFailed(1), false);
  assert.equal(ctrl.connectionState, 'authenticating');

  // Gen 2 connects and retries prompt-1 with the EXACT SAME idempotencyKey
  const connected2 = ctrl.onServerConnected(2);
  assert.equal(connected2.accepted, true);
  assert.equal(connected2.toFlush.length, 1);
  const retried = connected2.toFlush[0];
  assert.equal(retried.type, 'input');
  if (retried.type === 'input') {
    assert.equal(retried.idempotencyKey, 'idem-1');
  }

  // Server ack settles prompt-1
  assert.equal(ctrl.onServerAck(2, 'idem-1'), true);
  assert.equal(ctrl.queuedCount, 0);

  // 4001 auth close stops reconnection permanently
  const authClose = ctrl.onSocketClose(2, 4001);
  assert.equal(authClose.accepted, true);
  assert.equal(authClose.authFailed, true);
  assert.equal(authClose.shouldReconnect, false);
  assert.equal(ctrl.connectionState, 'disconnected');
});

test('OfflineQueueEngine prevents duplicate concurrent flushes, recovers stranded sending entries, and enforces retry/capacity bounds', async () => {
  const store = new InMemoryOfflineStore();
  let idSeq = 0;
  const engine = new OfflineQueueEngine(store, {
    maxItems: 2,
    maxAttempts: 2,
    generateId: () => `oq-${++idSeq}`,
  });

  await engine.enqueue({ type: 'input', sessionId: 's1', content: 'first' }, 100);
  await engine.enqueue({ type: 'input', sessionId: 's1', content: 'second' }, 200);
  await assert.rejects(
    () => engine.enqueue({ type: 'input', sessionId: 's1', content: 'overflow' }, 300),
    /Offline queue is full/
  );

  // Simulate crash leaving entry 1 stranded in 'sending' state
  const stranded = await store.get('oq-1');
  assert.ok(stranded);
  stranded.status = 'sending';
  await store.put(stranded);

  // Fire 4 concurrent sync() calls — synchronous mutex must deliver each message ONCE
  const deliveredKeys: string[] = [];
  const sendFn = async (msg: ClientMessage): Promise<boolean> => {
    await new Promise((r) => setTimeout(r, 15));
    if (msg.type === 'input' && msg.idempotencyKey) {
      deliveredKeys.push(msg.idempotencyKey);
    }
    return true;
  };

  const results = await Promise.all([
    engine.sync(sendFn),
    engine.sync(sendFn),
    engine.sync(sendFn),
    engine.sync(sendFn),
  ]);

  assert.deepEqual(deliveredKeys, ['oq-1', 'oq-2']);
  assert.equal(results[0].acked, 2);
  assert.equal(await engine.count(), 0);

  // Bounded retry ceiling -> transitions to failed after maxAttempts
  const failingId = await engine.enqueue({ type: 'input', sessionId: 's1', content: 'always-fail' }, 400);
  const s1 = await engine.sync(async () => false);
  assert.equal(s1.retried, 1);
  assert.equal((await store.get(failingId))?.status, 'queued');

  const s2 = await engine.sync(async () => false);
  assert.equal(s2.failed, 1);
  assert.equal((await store.get(failingId))?.status, 'failed');
});
