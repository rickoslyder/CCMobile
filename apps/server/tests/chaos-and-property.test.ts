import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jwt from 'jsonwebtoken';
import {
  LIMITS,
  isNormalizedPathContained,
  parseClientMessage,
  validatePushSubscription,
} from '@claude-code-mobile/shared';
import { createPathJail } from '../src/primitives/path-jail.ts';
import {
  buildAuthConfig,
  timingSafeEqualStrings,
  verifyAuthToken,
} from '../src/primitives/auth.ts';
import { ProcessManager } from '../src/process-manager.ts';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)];
}

test('Seeded property fuzz: PathJail prevents 100% of traversal, prefix-collision, symlink, and NUL jailbreaks', async () => {
  const rng = mulberry32(0xc0ffee17);
  const base = mkdtempSync(join(tmpdir(), 'ccm-fuzz-jail-'));

  try {
    const jailDir = join(base, 'proj');
    const siblingDir = join(base, 'proj-evil');
    const outsideDir = join(base, 'secret');
    mkdirSync(jailDir);
    mkdirSync(siblingDir);
    mkdirSync(outsideDir);

    writeFileSync(join(jailDir, 'safe.txt'), 'ok', 'utf8');
    writeFileSync(join(siblingDir, 's.txt'), 'no', 'utf8');
    writeFileSync(join(outsideDir, 'x.txt'), 'no', 'utf8');
    symlinkSync(join(outsideDir, 'x.txt'), join(jailDir, 'sym-file'));
    symlinkSync(outsideDir, join(jailDir, 'sym-dir'));
    symlinkSync(join(outsideDir, 'nonexistent.txt'), join(jailDir, 'sym-dangling'));

    const jail = createPathJail([jailDir]);

    const attackVectors = [
      () => join(jailDir, '..', 'secret', 'x.txt'),
      () => join(jailDir, '..', 'proj-evil', 's.txt'),
      () => `${jailDir}-evil/s.txt`,
      () => `${jailDir}_backup/x.txt`,
      () => join(jailDir, 'sym-file'),
      () => join(jailDir, 'sym-dir', 'x.txt'),
      () => join(jailDir, 'sym-dir', `new-${Math.floor(rng() * 999)}.txt`),
      () => join(jailDir, 'sym-dangling'),
      () => `${jailDir}/safe.txt\0.png`,
      () => `${jailDir}/\0/../secret/x.txt`,
      () => `relative/${Math.floor(rng() * 100)}/file.ts`,
      () => '/etc/passwd',
    ];

    for (let i = 0; i < 120; i += 1) {
      const candidate = pick(rng, attackVectors)();
      await assert.rejects(() => jail.resolveExistingPath(candidate, 'read'));
      await assert.rejects(() => jail.resolveWritablePath(candidate, 'write'));
    }

    // Valid paths inside jail always resolve cleanly and stay contained
    for (let i = 0; i < 30; i += 1) {
      const target = join(jailDir, `sub_${i}`, `leaf_${i}.txt`);
      const resolved = await jail.resolveWritablePath(target, 'write');
      assert.equal(isNormalizedPathContained(jail.allowedRoots[0], resolved), true);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Seeded property fuzz: wire parser, JWT auth, and push validator never throw and fail closed on adversarial inputs', () => {
  const rng = mulberry32(0xbad5eed1);

  const badPayloads: unknown[] = [
    null,
    undefined,
    42,
    'string',
    [],
    {},
    { type: 123 },
    { type: 'unknown-op' },
    { type: 'input', sessionId: '-flag', content: 'hi' },
    { type: 'input', sessionId: 'ok', content: '' },
    { type: 'input', sessionId: 'ok', content: 'a'.repeat(LIMITS.MAX_PROMPT_CHARS + 5) },
    { type: 'start', projectPath: '/tmp', resume: '--print' },
    { type: 'start', projectPath: '/tmp/a\0b' },
    { type: 'read-file', path: '' },
    { type: 'write-file', path: '/tmp/x', content: 999 },
    { type: 'git-diff', projectPath: '/tmp', file: '../../etc/shadow' },
    { type: 'git-diff', projectPath: '/tmp', file: '/abs/file' },
    JSON.parse('{"type":"ping","__proto__":{"admin":true}}'),
    JSON.parse('{"type":"list-sessions","constructor":{"prototype":{}}}'),
  ];

  for (let i = 0; i < 150; i += 1) {
    const sample = badPayloads[i % badPayloads.length];
    const result = parseClientMessage(sample);
    assert.equal(result.ok, false);
  }

  // JWT tampering & alg-confusion fuzz
  const secret = 'chaos-test-secret-with-high-entropy-0123456789';
  const authConfig = buildAuthConfig({
    NODE_ENV: 'production',
    API_KEY: 'chaos-api-key-0123456789abcdef',
    JWT_SECRET: secret,
  });

  const validJwt = jwt.sign({ sub: 'user-1' }, secret, { algorithm: 'HS256', expiresIn: '5m' });
  const parts = validJwt.split('.');
  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const hs512Jwt = jwt.sign({ sub: 'user-1' }, secret, { algorithm: 'HS512', expiresIn: '5m' });
  const expiredJwt = jwt.sign({ sub: 'user-1' }, secret, { algorithm: 'HS256', expiresIn: -10 });

  const badTokens = [
    '',
    ' ',
    'Bearer ',
    `Bearer ${noneHeader}.${parts[1]}.`,
    `Bearer ${noneHeader}.${parts[1]}.${parts[2]}`,
    `Bearer ${hs512Jwt}`,
    `Bearer ${expiredJwt}`,
    `Bearer ${parts[0]}.${parts[1]}.tampered_sig`,
    'short',
    'x'.repeat(5000),
  ];

  for (const tok of badTokens) {
    assert.equal(verifyAuthToken(tok, authConfig).ok, false);
    assert.equal(timingSafeEqualStrings(tok, authConfig.apiKey), false);
  }
  assert.equal(verifyAuthToken(`Bearer ${validJwt}`, authConfig).ok, true);

  // SSRF push endpoints
  const goodKeys = {
    p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  };
  for (const badHost of [
    'http://fcm.googleapis.com/x',
    'https://localhost/x',
    'https://127.0.0.1/x',
    'https://10.1.2.3/x',
    'https://172.16.0.1/x',
    'https://192.168.1.1/x',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/x',
    'https://[fd00::1]/x',
    'https://[::ffff:127.0.0.1]/x',
    'https://internal.local/x',
  ]) {
    assert.equal(validatePushSubscription({ endpoint: badHost, keys: goodKeys }).ok, false);
  }
});

test('Chaos test: rapid ProcessManager spawn/stop/restart with same sessionId leaves zero orphans and resists stale kill timers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-pm-chaos-'));
  try {
    // Stubborn mock child that ignores stdin EOF and exits on SIGTERM (tests escalation timer + restart safety)
    const mockBin = join(dir, 'stubborn-claude.mjs');
    writeFileSync(
      mockBin,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'chaos' }) + '\\n');
process.stdin.resume();
const keepAlive = setInterval(() => {}, 1000);
process.on('SIGTERM', () => {
  clearInterval(keepAlive);
  process.exit(0);
});
`,
      'utf8'
    );
    chmodSync(mockBin, 0o755);

    const pm = new ProcessManager({
      claudePath: mockBin,
      maxConcurrentSessions: 2,
      stopGraceMs: 40,
      sigkillGraceMs: 200,
      cleanupSigkillMs: 120,
    });

    const sid = 'chaos-session-1';
    for (let cycle = 0; cycle < 4; cycle += 1) {
      // Concurrent ensureSessionRunning calls must coalesce into ONE child process
      const [idA, idB] = await Promise.all([
        pm.ensureSessionRunning(dir, sid),
        pm.ensureSessionRunning(dir, sid),
      ]);
      assert.equal(idA, sid);
      assert.equal(idB, sid);
      assert.equal(pm.getActiveSessions().length, 1);

      const genBeforeStop = pm.getSession(sid)?.generation;
      assert.ok(genBeforeStop);

      // Stop and immediately start next generation — startSession waits for clean teardown
      pm.stopSession(sid);
      const restarted = await pm.startSession(dir, sid);
      assert.equal(restarted, sid);

      const newSession = pm.getSession(sid);
      assert.ok(newSession);
      assert.ok(newSession.generation > genBeforeStop);

      // Wait past old timer window (80ms > 40ms stopGraceMs) and verify NEW generation is STILL alive!
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(pm.isRunning(sid), true, `cycle ${cycle}: restarted generation was killed by stale timer`);
    }

    await pm.cleanup();
    assert.equal(pm.getActiveSessions().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
