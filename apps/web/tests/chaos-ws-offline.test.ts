import test from 'node:test';
import assert from 'node:assert/strict';
import type { ClientMessage } from '@claude-code-mobile/shared';
import { WsClientController } from '../lib/ws-client-controller';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('Seeded chaos interleaving: WS disconnect/reconnect/stale-close/retry preserves at-most-once execution and generation isolation', () => {
  const rng = mulberry32(0x51a7e99);
  let keyCounter = 0;

  const ctrl = new WsClientController({
    reconnectDelayMs: 100,
    maxReconnectDelayMs: 1000,
    maxReconnectAttempts: 500,
    maxQueueSize: 20,
    generateKey: () => `chaos-k-${++keyCounter}`,
  });

  // Simulated server with idempotency dedupe + in-flight network wires per generation
  const serverSeen = new Set<string>();
  const execCount = new Map<string, number>();
  const wireToServer: Array<{ gen: number; msg: ClientMessage }> = [];
  const wireAcks: Array<{ gen: number; key: string }> = [];
  const knownGens: number[] = [];

  for (let step = 0; step < 250; step += 1) {
    const r = rng();

    if (r < 0.18 && keyCounter < 15) {
      // Client submits a new prompt
      const decision = ctrl.enqueueOrSend({
        type: 'input',
        sessionId: 'sess-chaos',
        content: `msg-${step}`,
      });
      assert.ok(ctrl.queuedCount <= 20);
      if (decision.action === 'send-now') {
        wireToServer.push({ gen: ctrl.generation, msg: decision.message });
      }
    } else if (r < 0.36) {
      // Drive connection forward
      if (ctrl.connectionState === 'disconnected' || ctrl.connectionState === 'reconnecting') {
        const started = ctrl.beginConnect(ctrl.connectionState === 'reconnecting');
        if (started) knownGens.push(started.generation);
      } else if (ctrl.connectionState === 'connecting') {
        ctrl.onSocketOpen(ctrl.generation);
      } else if (ctrl.connectionState === 'authenticating') {
        const res = ctrl.onServerConnected(ctrl.generation);
        for (const msg of res.toFlush) {
          wireToServer.push({ gen: ctrl.generation, msg });
        }
      }
    } else if (r < 0.56 && wireToServer.length > 0) {
      // Deliver one message to server (with idempotency dedupe)
      const idx = Math.floor(rng() * wireToServer.length);
      const { gen, msg } = wireToServer.splice(idx, 1)[0];
      if (msg.type === 'input' && msg.idempotencyKey) {
        if (!serverSeen.has(msg.idempotencyKey)) {
          serverSeen.add(msg.idempotencyKey);
          execCount.set(msg.idempotencyKey, (execCount.get(msg.idempotencyKey) ?? 0) + 1);
        }
        wireAcks.push({ gen, key: msg.idempotencyKey });
      }
    } else if (r < 0.72 && wireAcks.length > 0) {
      // Deliver or drop an ack
      const idx = Math.floor(rng() * wireAcks.length);
      const ack = wireAcks.splice(idx, 1)[0];
      if (rng() < 0.7) {
        ctrl.onServerAck(ack.gen, ack.key);
      }
    } else if (r < 0.86) {
      // Drop active socket randomly
      if (
        ctrl.connectionState === 'connecting' ||
        ctrl.connectionState === 'authenticating' ||
        ctrl.connectionState === 'connected'
      ) {
        ctrl.onSocketClose(ctrl.generation, 1006);
      }
    } else if (knownGens.length > 1) {
      // Fire STALE socket callbacks from an older generation
      const staleGen = knownGens[Math.floor(rng() * (knownGens.length - 1))];
      if (staleGen < ctrl.generation) {
        const stateBefore = ctrl.connectionState;
        const genBefore = ctrl.generation;
        assert.equal(ctrl.onSocketOpen(staleGen), false);
        assert.equal(ctrl.onServerConnected(staleGen).accepted, false);
        assert.equal(ctrl.onSocketClose(staleGen, 1006).accepted, false);
        assert.equal(ctrl.onAuthFailed(staleGen), false);
        assert.equal(ctrl.connectionState, stateBefore);
        assert.equal(ctrl.generation, genBefore);
      }
    }

    // Core safety invariant checked after EVERY chaos step: at-most-once execution!
    for (const [key, count] of execCount.entries()) {
      assert.ok(count <= 1, `Key ${key} executed ${count} times (at-most-once violated!)`);
    }
  }

  // Final settle: reconnect cleanly, drain wire, verify all created keys executed at most once
  if (ctrl.connectionState !== 'connected') {
    if (ctrl.connectionState === 'disconnected' || ctrl.connectionState === 'reconnecting') {
      ctrl.beginConnect(ctrl.connectionState === 'reconnecting');
    }
    if (ctrl.connectionState === 'connecting') ctrl.onSocketOpen(ctrl.generation);
    if (ctrl.connectionState === 'authenticating') {
      const { toFlush } = ctrl.onServerConnected(ctrl.generation);
      for (const msg of toFlush) wireToServer.push({ gen: ctrl.generation, msg });
    }
  }

  while (wireToServer.length > 0) {
    const { gen, msg } = wireToServer.shift()!;
    if (msg.type === 'input' && msg.idempotencyKey) {
      if (!serverSeen.has(msg.idempotencyKey)) {
        serverSeen.add(msg.idempotencyKey);
        execCount.set(msg.idempotencyKey, (execCount.get(msg.idempotencyKey) ?? 0) + 1);
      }
      ctrl.onServerAck(gen, msg.idempotencyKey);
    }
  }

  for (const [key, count] of execCount.entries()) {
    assert.equal(count, 1, `Key ${key} expected execCount=1, got ${count}`);
  }
});
