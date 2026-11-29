import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addSubscription,
  getSubscriptions,
  resetSubscriptionStoreForTest,
  subscriptions,
  verifyPushApiAuthorization,
} from '../lib/push-subscriptions';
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

function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

test('Finding #6 (web): push API auth fails closed on unset/staging/default-dev NODE_ENV, supports HS256 JWT, and hydrates/serializes persisted subscriptions', async () => {
  const env = process.env as Record<string, string | undefined>;
  const savedEnv = {
    NODE_ENV: env.NODE_ENV,
    PUSH_API_SECRET: env.PUSH_API_SECRET,
    API_KEY: env.API_KEY,
    JWT_SECRET: env.JWT_SECRET,
    ALLOW_INSECURE_DEV_NO_AUTH: env.ALLOW_INSECURE_DEV_NO_AUTH,
    ALLOW_INSECURE_DEV_AUTH: env.ALLOW_INSECURE_DEV_AUTH,
    PUSH_SUBSCRIPTIONS_FILE: env.PUSH_SUBSCRIPTIONS_FILE,
  };

  const tmpDir = mkdtempSync(join(tmpdir(), 'ccm-push-persist-'));
  const storeFile = join(tmpDir, 'push-subs.json');

  try {
    delete env.PUSH_API_SECRET;
    delete env.API_KEY;
    delete env.JWT_SECRET;
    delete env.ALLOW_INSECURE_DEV_NO_AUTH;
    delete env.ALLOW_INSECURE_DEV_AUTH;

    const emptyHeaders = new Headers();

    // 1. Unset NODE_ENV MUST fail closed (503)
    delete env.NODE_ENV;
    assert.equal(verifyPushApiAuthorization(emptyHeaders).ok, false);

    // 2. Staging NODE_ENV MUST fail closed even if dev flag is set
    env.NODE_ENV = 'staging';
    env.ALLOW_INSECURE_DEV_NO_AUTH = 'true';
    assert.equal(verifyPushApiAuthorization(emptyHeaders).ok, false);

    // 3. Development WITHOUT explicit opt-in MUST fail closed
    env.NODE_ENV = 'development';
    delete env.ALLOW_INSECURE_DEV_NO_AUTH;
    assert.equal(verifyPushApiAuthorization(emptyHeaders).ok, false);

    // 4. Development WITH explicit opt-in === 'true' succeeds
    env.ALLOW_INSECURE_DEV_NO_AUTH = 'true';
    assert.equal(verifyPushApiAuthorization(emptyHeaders).ok, true);

    // 5. HS256 JWT works when JWT_SECRET is set; alg:none rejected
    delete env.ALLOW_INSECURE_DEV_NO_AUTH;
    env.NODE_ENV = 'production';
    const jwtSecret = 'push-jwt-secret-strong-0123456789abcdef';
    env.JWT_SECRET = jwtSecret;
    const validJwt = signHs256Jwt({ sub: 'alice', exp: Math.floor(Date.now() / 1000) + 300 }, jwtSecret);
    const noneJwt = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"alice"}').toString('base64url')}.`;
    assert.equal(
      verifyPushApiAuthorization(new Headers({ authorization: `Bearer ${validJwt}` })).ok,
      true
    );
    assert.equal(
      verifyPushApiAuthorization(new Headers({ authorization: `Bearer ${noneJwt}` })).ok,
      false
    );

    // 6. Cold start hydration preserves existing persisted subscriptions (never wipes!)
    const keys = {
      p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    };
    const sub1 = { endpoint: 'https://fcm.googleapis.com/fcm/send/existing-sub-1', keys };
    const sub2 = { endpoint: 'https://fcm.googleapis.com/fcm/send/new-sub-2', keys };
    const sub3 = { endpoint: 'https://fcm.googleapis.com/fcm/send/new-sub-3', keys };

    writeFileSync(storeFile, JSON.stringify([sub1], null, 2) + '\n', 'utf8');
    env.PUSH_SUBSCRIPTIONS_FILE = storeFile;
    resetSubscriptionStoreForTest();

    // Concurrent mutations hydrate existing sub1 first and serialize writes without losing any entry
    const [r2, r3] = await Promise.all([addSubscription(sub2), addSubscription(sub3)]);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);

    const onDisk = JSON.parse(readFileSync(storeFile, 'utf8')) as Array<{ endpoint: string }>;
    const endpoints = onDisk.map((s) => s.endpoint).sort();
    assert.deepEqual(endpoints, [sub1.endpoint, sub2.endpoint, sub3.endpoint].sort());

    // Even simulating cold start via subscriptions.clear() preserves persisted entries
    subscriptions.clear();
    const sub4 = { endpoint: 'https://fcm.googleapis.com/fcm/send/new-sub-4', keys };
    assert.equal((await addSubscription(sub4)).ok, true);
    assert.equal(getSubscriptions().length, 4);
  } finally {
    resetSubscriptionStoreForTest();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Finding #9: WsClientController clears server-rejected frames (no replay/capacity clog) and expires unacked entries', () => {
  let seq = 0;
  const ctrl = new WsClientController({
    maxQueueSize: 2,
    unackedTimeoutMs: 5000,
    generateKey: () => `k-${++seq}`,
  });

  ctrl.beginConnect();
  ctrl.onSocketOpen(1);
  ctrl.onServerConnected(1, 1000);

  // Send 2 frames that the server rejects with keyed error frames
  const s1 = ctrl.enqueueOrSend({ type: 'input', sessionId: 's1', content: 'bad-1' }, 1000);
  const s2 = ctrl.enqueueOrSend({ type: 'start', projectPath: '/forbidden' }, 1000);
  assert.equal(s1.action, 'send-now');
  assert.equal(s2.action, 'send-now');
  assert.equal(ctrl.queuedCount, 2);

  assert.equal(ctrl.onServerError(1, s1.idempotencyKey), true);
  assert.equal(ctrl.onServerError(1, s2.idempotencyKey), true);
  assert.equal(ctrl.queuedCount, 0);

  // 3rd valid send succeeds (NOT 'dropped-full')
  const s3 = ctrl.enqueueOrSend({ type: 'input', sessionId: 's1', content: 'good-3' }, 1100);
  assert.equal(s3.action, 'send-now');
  assert.equal(ctrl.onServerAck(1, s3.idempotencyKey!), true);
  assert.equal(ctrl.queuedCount, 0);

  // Reconnect does NOT replay the server-rejected frames
  ctrl.onSocketClose(1, 1006);
  ctrl.beginConnect(true);
  ctrl.onSocketOpen(2);
  const reconnected = ctrl.onServerConnected(2, 2000);
  assert.equal(reconnected.accepted, true);
  assert.equal(reconnected.toFlush.length, 0);

  // Unkeyed/unacked timeout expires stale sending frames cleanly so capacity never wedges
  const s4 = ctrl.enqueueOrSend({ type: 'input', sessionId: 's1', content: 'unacked-1' }, 2000);
  const s5 = ctrl.enqueueOrSend({ type: 'input', sessionId: 's1', content: 'unacked-2' }, 2000);
  assert.equal(s4.action, 'send-now');
  assert.equal(s5.action, 'send-now');
  assert.equal(ctrl.queuedCount, 2);

  // Past unackedTimeoutMs (2000 + 5000 = 7000), sending a new frame prunes expired entries
  const s6 = ctrl.enqueueOrSend({ type: 'input', sessionId: 's1', content: 'fresh-after-ttl' }, 8000);
  assert.equal(s6.action, 'send-now');
  assert.equal(ctrl.queuedCount, 1);
});

test('Finding #9: OfflineQueueEngine excludes failed entries from active capacity and supports bounded eviction/dismissal/retry', async () => {
  const store = new InMemoryOfflineStore();
  let seq = 0;
  const engine = new OfflineQueueEngine(store, {
    maxItems: 1,
    maxAttempts: 1,
    generateId: () => `f-${++seq}`,
  });

  // Fail 1 item completely (status -> 'failed')
  const failedId1 = await engine.enqueue({ type: 'input', sessionId: 's1', content: 'fail-1' }, 100);
  const sync1 = await engine.sync(async () => false);
  assert.equal(sync1.failed, 1);
  assert.equal((await store.get(failedId1))?.status, 'failed');
  assert.equal(await engine.count(), 0); // active count excludes terminal 'failed'

  // Enqueuing a new item MUST SUCCEED even with maxItems: 1!
  const okId = await engine.enqueue({ type: 'input', sessionId: 's1', content: 'next-ok' }, 200);
  assert.equal(await engine.count(), 1);
  const sync2 = await engine.sync(async () => true);
  assert.equal(sync2.acked, 1);
  assert.equal(await engine.count(), 0);

  // retryFailed requeues a failed entry cleanly
  assert.equal(await engine.retryFailed(failedId1), true);
  assert.equal(await engine.count(), 1);
  const sync3 = await engine.sync(async () => false);
  assert.equal(sync3.failed, 1);

  // dismissFailed cleans up failed entries
  assert.equal(await engine.dismissFailed(failedId1), 1);
  assert.equal((await engine.getFailedMessages()).length, 0);
  assert.equal(okId, 'f-2');
});
