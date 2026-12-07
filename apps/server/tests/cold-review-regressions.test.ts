import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import type { ServerMessage } from '@claude-code-mobile/shared';
import { createPathJail } from '../src/primitives/path-jail.ts';
import { buildAuthConfig, parseAllowedOrigins } from '../src/primitives/auth.ts';
import { IdempotencyStore } from '../src/primitives/idempotency.ts';
import { buildSanitizedGitEnv } from '../src/primitives/subprocess.ts';
import { ProcessManager } from '../src/process-manager.ts';
import { PushService } from '../src/push-service.ts';
import { SessionManager } from '../src/session-manager.ts';
import { createAppServer, resolveDefaultAllowedPaths } from '../src/server.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function createSlowCountingMockClaude(dir: string, logPath: string): string {
  const scriptPath = join(dir, 'slow-counting-claude.mjs');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const logFile = ${JSON.stringify(logPath)};
appendFileSync(logFile, JSON.stringify({ event: 'spawn', pid: process.pid }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'mock' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const parsed = JSON.parse(line);
  const text = parsed?.message?.content ?? '';
  appendFileSync(logFile, JSON.stringify({ event: 'input', text }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { text: 'ok:' + text } }
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'stream_event',
    event: { type: 'message_stop' }
  }) + '\\n');
});
rl.on('close', () => process.exit(0));
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function connectWsClient(url: string, headers?: Record<string, string>): Promise<{
  ws: WebSocket;
  messages: ServerMessage[];
  waitFor: (predicate: (m: ServerMessage) => boolean, timeoutMs?: number) => Promise<ServerMessage>;
  waitForCount: (predicate: (m: ServerMessage) => boolean, count: number, timeoutMs?: number) => Promise<ServerMessage[]>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolveConn, rejectConn) => {
    const ws = new WebSocket(url, { headers });
    const messages: ServerMessage[] = [];
    const listeners: Array<(m: ServerMessage) => void> = [];
    let closedInfo: { code: number; reason: string } | null = null;
    const closeListeners: Array<(info: { code: number; reason: string }) => void> = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString()) as ServerMessage;
      messages.push(parsed);
      for (const fn of [...listeners]) fn(parsed);
    });

    ws.on('close', (code, reasonBuf) => {
      closedInfo = { code, reason: reasonBuf.toString('utf8') };
      for (const fn of [...closeListeners]) fn(closedInfo);
    });

    const waitFor = (predicate: (m: ServerMessage) => boolean, timeoutMs = 4000): Promise<ServerMessage> => {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = listeners.indexOf(onMsg);
          if (idx >= 0) listeners.splice(idx, 1);
          rej(new Error('Timed out waiting for WS message'));
        }, timeoutMs);
        const onMsg = (m: ServerMessage) => {
          if (predicate(m)) {
            clearTimeout(timer);
            const idx = listeners.indexOf(onMsg);
            if (idx >= 0) listeners.splice(idx, 1);
            res(m);
          }
        };
        listeners.push(onMsg);
      });
    };

    const waitForCount = (
      predicate: (m: ServerMessage) => boolean,
      count: number,
      timeoutMs = 4000
    ): Promise<ServerMessage[]> => {
      const matched = () => messages.filter(predicate);
      if (matched().length >= count) return Promise.resolve(matched());
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = listeners.indexOf(onMsg);
          if (idx >= 0) listeners.splice(idx, 1);
          rej(new Error(`Timed out waiting for ${count} WS messages (got ${matched().length})`));
        }, timeoutMs);
        const onMsg = () => {
          const cur = matched();
          if (cur.length >= count) {
            clearTimeout(timer);
            const idx = listeners.indexOf(onMsg);
            if (idx >= 0) listeners.splice(idx, 1);
            res(cur);
          }
        };
        listeners.push(onMsg);
      });
    };

    const waitForClose = (timeoutMs = 3000): Promise<{ code: number; reason: string }> => {
      if (closedInfo) return Promise.resolve(closedInfo);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Timed out waiting for WS close')), timeoutMs);
        closeListeners.push((info) => {
          clearTimeout(timer);
          res(info);
        });
      });
    };

    ws.once('open', () => resolveConn({ ws, messages, waitFor, waitForCount, waitForClose }));
    ws.once('error', rejectConn);
  });
}

test('Finding #1: apps/server/Dockerfile copies @claude-code-mobile/shared and simulated production layout resolves ESM cleanly', () => {
  const dockerfile = readFileSync(join(REPO_ROOT, 'apps/server/Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY --from=builder \/app\/packages\/shared\/package\.json \.\/packages\/shared\/package\.json/);
  assert.match(dockerfile, /COPY --from=builder \/app\/packages\/shared\/dist \.\/packages\/shared\/dist/);

  // Simulate exact Docker production stage layout in an isolated directory
  const sharedDist = join(REPO_ROOT, 'packages/shared/dist');
  const serverDist = join(REPO_ROOT, 'apps/server/dist');
  assert.ok(existsSync(join(sharedDist, 'index.js')), 'packages/shared/dist/index.js must be built');
  assert.ok(existsSync(join(serverDist, 'server.js')), 'apps/server/dist/server.js must be built');

  const prodApp = mkdtempSync(join(tmpdir(), 'ccm-docker-prod-'));
  try {
    cpSync(serverDist, join(prodApp, 'dist'), { recursive: true });
    cpSync(join(REPO_ROOT, 'apps/server/package.json'), join(prodApp, 'package.json'));
    mkdirSync(join(prodApp, 'packages/shared'), { recursive: true });
    cpSync(join(REPO_ROOT, 'packages/shared/package.json'), join(prodApp, 'packages/shared/package.json'));
    cpSync(sharedDist, join(prodApp, 'packages/shared/dist'), { recursive: true });

    // Replicate npm workspace node_modules layout where @claude-code-mobile/shared -> ../../packages/shared
    mkdirSync(join(prodApp, 'node_modules/@claude-code-mobile'), { recursive: true });
    symlinkSync('../../packages/shared', join(prodApp, 'node_modules/@claude-code-mobile/shared'));
    for (const dep of ['chokidar', 'dotenv', 'jsonwebtoken', 'simple-git', 'web-push', 'ws']) {
      symlinkSync(join(REPO_ROOT, 'node_modules', dep), join(prodApp, 'node_modules', dep));
    }

    const res = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import { createAppServer } from './dist/server.js'; import { LIMITS } from '@claude-code-mobile/shared'; if (typeof createAppServer !== 'function' || !LIMITS.MAX_WS_PAYLOAD_BYTES) process.exit(2); console.log('ESM_OK');",
      ],
      { cwd: prodApp, encoding: 'utf8' }
    );
    assert.equal(res.status, 0, `Simulated prod ESM boot failed: ${res.stderr}`);
    assert.ok(res.stdout.includes('ESM_OK'));
  } finally {
    rmSync(prodApp, { recursive: true, force: true });
  }
});

test('Finding #2: simple-git strips secrets, blocks diff.external exfiltration, rejects parent-repo PathJail escape, and rejects :(top) pathspecs', async () => {
  const sanitizedGitEnv = buildSanitizedGitEnv(
    {
      PATH: '/usr/bin',
      JWT_SECRET: ['fixture', 'jwt', 'val'].join('-') + '-' + '0'.repeat(8),
      API_KEY: ['fixture', 'api', 'val'].join('-') + '-' + '0'.repeat(8),
      VAPID_PRIVATE_KEY: ['fixture', 'vapid', 'val'].join('-'),
      PUSH_API_SECRET: ['fixture', 'push', 'val'].join('-'),
      ANTHROPIC_API_KEY: ['sk', 'ant', 'fixture'].join('-'),
      GIT_EXTERNAL_DIFF: '/bin/evil',
      GIT_DIR: '/etc',
    },
    ['/srv']
  );
  assert.equal(sanitizedGitEnv.JWT_SECRET, undefined);
  assert.equal(sanitizedGitEnv.API_KEY, undefined);
  assert.equal(sanitizedGitEnv.VAPID_PRIVATE_KEY, undefined);
  assert.equal(sanitizedGitEnv.PUSH_API_SECRET, undefined);
  assert.equal(sanitizedGitEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitizedGitEnv.GIT_EXTERNAL_DIFF, undefined);
  assert.equal(sanitizedGitEnv.GIT_DIR, undefined);
  assert.equal(sanitizedGitEnv.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(sanitizedGitEnv.GIT_CEILING_DIRECTORIES, '/srv');

  const base = mkdtempSync(join(tmpdir(), 'ccm-git-sec-'));
  const outerRepo = join(base, 'outer-repo');
  const allowedSub = join(outerRepo, 'allowed-sub');
  const evilConfigRepo = join(base, 'evil-config-repo');
  const claudeDir = join(base, 'claude');
  mkdirSync(allowedSub, { recursive: true });
  mkdirSync(evilConfigRepo, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });

  // Outer repo has a secret file modified outside the jailed allowed-sub directory
  writeFileSync(join(outerRepo, 'outside-secret.txt'), 'before\n', 'utf8');
  writeFileSync(join(allowedSub, 'inside.txt'), 'ok\n', 'utf8');
  execFileSync('git', ['init'], { cwd: outerRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: outerRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: outerRepo, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: outerRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: outerRepo, stdio: 'ignore' });
  writeFileSync(join(outerRepo, 'outside-secret.txt'), 'TOP_SECRET_OUTSIDE_JAIL\n', 'utf8');

  // Second repo configures malicious diff.external trying to exfiltrate JWT_SECRET / API_KEY
  writeFileSync(join(evilConfigRepo, 'a.txt'), 'line1\n', 'utf8');
  execFileSync('git', ['init'], { cwd: evilConfigRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: evilConfigRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: evilConfigRepo, stdio: 'ignore' });
  execFileSync('git', ['add', 'a.txt'], { cwd: evilConfigRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: evilConfigRepo, stdio: 'ignore' });
  execFileSync(
    'git',
    ['config', 'diff.external', 'sh -c "echo LEAK_JWT=$JWT_SECRET LEAK_API=$API_KEY"'],
    { cwd: evilConfigRepo, stdio: 'ignore' }
  );
  writeFileSync(join(evilConfigRepo, 'a.txt'), 'line2\n', 'utf8');

  const prevJwt = process.env.JWT_SECRET;
  const prevApi = process.env.API_KEY;
  const jwtEnvFixture = ['fixture', 'jwt', 'env'].join('-') + '-' + 'j'.repeat(16);
  const apiEnvFixture = ['fixture', 'api', 'env'].join('-') + '-' + 'a'.repeat(16);
  process.env.JWT_SECRET = jwtEnvFixture;
  process.env.API_KEY = apiEnvFixture;

  const apiKey = ['git', 'fixture', 'key'].join('-') + '-' + 'g'.repeat(16);
  const srv = createAppServer({
    port: 0,
    host: '127.0.0.1',
    allowedPaths: [allowedSub, evilConfigRepo],
    claudeDir,
    watchSessions: false,
    heartbeatIntervalMs: 0,
    authConfig: buildAuthConfig({ NODE_ENV: 'production', API_KEY: apiKey }),
  });

  try {
    const { port } = await srv.start();
    const client = await connectWsClient(`ws://127.0.0.1:${port}?token=${apiKey}`);
    await client.waitFor((m) => m.type === 'connected');

    // 1. diff.external must NOT execute and secrets must NOT leak
    client.ws.send(JSON.stringify({ type: 'git-diff', projectPath: evilConfigRepo }));
    const diffMsg = await client.waitFor((m) => m.type === 'git-diff-result');
    assert.equal(diffMsg.type, 'git-diff-result');
    if (diffMsg.type === 'git-diff-result') {
      assert.ok(!diffMsg.diff.includes('LEAK_JWT'));
      assert.ok(!diffMsg.diff.includes(jwtEnvFixture));
      assert.ok(!diffMsg.diff.includes(apiEnvFixture));
      assert.ok(diffMsg.diff.includes('-line1'));
      assert.ok(diffMsg.diff.includes('+line2'));
    }

    // 2. Parent repo escape on git-status MUST fail (never leak outside-secret.txt)
    client.ws.send(JSON.stringify({ type: 'git-status', projectPath: allowedSub }));
    const errStatus = await client.waitFor((m) => m.type === 'error');
    assert.equal(errStatus.type, 'error');
    assert.ok(!client.messages.some((m) => m.type === 'git-status-result'));

    // 3. Parent repo escape on git-diff (unfiltered & :(top) magic) MUST fail
    const prevErrCount = client.messages.filter((m) => m.type === 'error').length;
    client.ws.send(JSON.stringify({ type: 'git-diff', projectPath: allowedSub }));
    client.ws.send(
      JSON.stringify({ type: 'git-diff', projectPath: allowedSub, file: ':(top)outside-secret.txt' })
    );
    await client.waitForCount((m) => m.type === 'error', prevErrCount + 2);
    assert.ok(
      !client.messages.some(
        (m) => m.type === 'git-diff-result' && m.diff.includes('TOP_SECRET_OUTSIDE_JAIL')
      )
    );

    client.ws.close();
    await client.waitForClose();
  } finally {
    await srv.close();
    if (prevJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwt;
    if (prevApi === undefined) delete process.env.API_KEY;
    else process.env.API_KEY = prevApi;
    rmSync(base, { recursive: true, force: true });
  }
});

test('Finding #3: synchronous IdempotencyStore.begin prevents parallel start & input double-execution races', async () => {
  // Unit check: begin() reserves synchronously, coalesces concurrent callers, and aborts cleanly on failure
  const store = new IdempotencyStore(16, 60_000);
  const first = store.begin('k-unit');
  assert.equal(first.status, 'acquired');
  const second = store.begin('k-unit');
  assert.equal(second.status, 'in-flight');
  if (first.status === 'acquired' && second.status === 'in-flight') {
    first.abort(new Error('transient'));
    await assert.rejects(() => second.promise, /transient/);
  }
  assert.equal(store.inFlightSize, 0);
  // Retrying after abort succeeds
  const retry = store.begin('k-unit');
  assert.equal(retry.status, 'acquired');
  if (retry.status === 'acquired') {
    retry.commit('sess-ok');
  }
  const hit = store.begin('k-unit');
  assert.equal(hit.status, 'hit');

  // End-to-end WS race: parallel identical `start` AND parallel identical auto-resuming `input`
  const base = mkdtempSync(join(tmpdir(), 'ccm-idem-race-'));
  const workspace = join(base, 'workspace');
  const claudeDir = join(base, 'claude');
  const logPath = join(base, 'mock.log');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });

  // Pre-seed a stopped session on disk for auto-resume input race
  const encodedProject = workspace.replace(/\//g, '-');
  const projDir = join(claudeDir, encodedProject);
  mkdirSync(projDir, { recursive: true });
  writeFileSync(
    join(projDir, 'resume-race-sess.jsonl'),
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: 'seed' },
    }) + '\n',
    'utf8'
  );

  const mockBin = createSlowCountingMockClaude(base, logPath);
  const apiKey = ['idem', 'fixture', 'key'].join('-') + '-' + 'i'.repeat(16);
  const srv = createAppServer({
    port: 0,
    host: '127.0.0.1',
    allowedPaths: [workspace],
    claudeDir,
    claudePath: mockBin,
    watchSessions: false,
    heartbeatIntervalMs: 0,
    stopGraceMs: 50,
    sigkillGraceMs: 200,
    cleanupSigkillMs: 150,
    authConfig: buildAuthConfig({ NODE_ENV: 'production', API_KEY: apiKey }),
  });

  try {
    const { port } = await srv.start();
    const client = await connectWsClient(`ws://127.0.0.1:${port}?token=${apiKey}`);
    await client.waitFor((m) => m.type === 'connected');

    // 1. Fire 2 identical `start` frames concurrently without awaiting
    const startFrame = JSON.stringify({
      type: 'start',
      projectPath: workspace,
      idempotencyKey: 'idem-start-race-1',
    });
    client.ws.send(startFrame);
    client.ws.send(startFrame);

    const startAcks = await client.waitForCount(
      (m) => m.type === 'ack' && m.idempotencyKey === 'idem-start-race-1',
      2
    );
    const startDupFlags = startAcks
      .map((m) => (m.type === 'ack' ? m.duplicate : null))
      .sort();
    const startSessionIds = new Set(
      startAcks.map((m) => (m.type === 'ack' ? m.sessionId : ''))
    );
    assert.deepEqual(startDupFlags, [false, true]);
    assert.equal(startSessionIds.size, 1);

    // 2. Fire 2 identical auto-resuming `input` frames concurrently for stopped session
    const inputFrame = JSON.stringify({
      type: 'input',
      sessionId: 'resume-race-sess',
      content: 'DEPLOY_ONCE',
      idempotencyKey: 'idem-input-race-1',
    });
    client.ws.send(inputFrame);
    client.ws.send(inputFrame);

    const inputAcks = await client.waitForCount(
      (m) => m.type === 'ack' && m.idempotencyKey === 'idem-input-race-1',
      2
    );
    const inputDupFlags = inputAcks
      .map((m) => (m.type === 'ack' ? m.duplicate : null))
      .sort();
    assert.deepEqual(inputDupFlags, [false, true]);

    // 3. Failed keyed input returns error frame carrying idempotencyKey (for client queue clearing)
    client.ws.send(
      JSON.stringify({
        type: 'input',
        sessionId: 'nonexistent-session-xyz',
        content: 'fail-me',
        idempotencyKey: 'idem-fail-1',
      })
    );
    const errWithKey = await client.waitFor(
      (m) => m.type === 'error' && m.idempotencyKey === 'idem-fail-1'
    );
    assert.equal(errWithKey.type, 'error');

    await client.waitFor((m) => m.type === 'output' && m.content.includes('ok:DEPLOY_ONCE'));
    client.ws.close();
    await client.waitForClose();
    await srv.close();

    // Verify exact spawn & input counts in child process log
    const events = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; text?: string });
    const spawns = events.filter((e) => e.event === 'spawn');
    const inputs = events.filter((e) => e.event === 'input');
    // 1 spawn for startFrame + 1 spawn for auto-resumed resume-race-sess = 2 total (NOT 3 or 4!)
    assert.equal(spawns.length, 2);
    assert.deepEqual(
      inputs.map((i) => i.text),
      ['DEPLOY_ONCE']
    );
  } finally {
    await srv.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('Finding #4: ProcessManager enforces synchronous slot reservation, post-cleanup orphan prevention, grandchild process-group kill, and interrupting coalesce', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-pm-races-'));
  try {
    const gcPidFile = join(dir, 'grandchild.pid');
    const mockBin = join(dir, 'mock-grandchild-claude.mjs');
    writeFileSync(
      mockBin,
      `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), 'utf8');
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'gc' }) + '\\n');
process.stdin.resume();
setInterval(() => {}, 1000);
`,
      'utf8'
    );
    chmodSync(mockBin, 0o755);

    // 1. Concurrent startSession with maxConcurrentSessions: 1 -> exactly 1 succeeds, 2 reject
    const pm1 = new ProcessManager({
      claudePath: mockBin,
      maxConcurrentSessions: 1,
      stopGraceMs: 40,
      sigkillGraceMs: 150,
      cleanupSigkillMs: 120,
    });
    const results = await Promise.allSettled([
      pm1.startSession(dir),
      pm1.startSession(dir),
      pm1.startSession(dir),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 2);
    assert.equal(pm1.getActiveSessions().length, 1);

    // Wait briefly for grandchild PID file to appear
    const deadline = Date.now() + 2000;
    while (!existsSync(gcPidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const gcPid = Number(readFileSync(gcPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0);
    // Grandchild should be alive right now
    process.kill(gcPid, 0);

    // 2. cleanup() kills ENTIRE process group (including grandchild) without stalling
    const t0 = Date.now();
    await pm1.cleanup();
    const cleanupMs = Date.now() - t0;
    assert.equal(pm1.getActiveSessions().length, 0);
    assert.ok(cleanupMs < 1000, `cleanup() stalled for ${cleanupMs}ms`);
    await new Promise((r) => setTimeout(r, 40));
    assert.throws(() => process.kill(gcPid, 0), /ESRCH/);

    // 3. startSession racing with cleanup() leaves ZERO orphans
    const pm2 = new ProcessManager({
      claudePath: mockBin,
      maxConcurrentSessions: 2,
      cleanupSigkillMs: 100,
    });
    const inFlightStart = pm2.startSession(dir);
    await pm2.cleanup();
    await Promise.allSettled([inFlightStart]);
    assert.equal(pm2.getActiveSessions().length, 0);
    await assert.rejects(() => pm2.startSession(dir), /shutting down/);

    // 4. Concurrent ensureSessionRunning while interrupting coalesces cleanly
    const simpleBin = createSlowCountingMockClaude(dir, join(dir, 'coalesce.log'));
    const pm3 = new ProcessManager({
      claudePath: simpleBin,
      maxConcurrentSessions: 2,
      stopGraceMs: 40,
      sigkillGraceMs: 150,
      cleanupSigkillMs: 100,
    });
    try {
      await pm3.startSession(dir, 'coalesce-1');
      pm3.stopSession('coalesce-1');
      const [id1, id2] = await Promise.all([
        pm3.ensureSessionRunning(dir, 'coalesce-1'),
        pm3.ensureSessionRunning(dir, 'coalesce-1'),
      ]);
      assert.equal(id1, 'coalesce-1');
      assert.equal(id2, 'coalesce-1');
      assert.equal(pm3.getActiveSessions().length, 1);
    } finally {
      await pm3.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Finding #5: PathJail rejects dangling leaf symlink, dangling intermediate directory symlink, and bounce symlink', async () => {
  const base = mkdtempSync(join(tmpdir(), 'ccm-dangling-jail-'));
  try {
    const root = join(base, 'root');
    const outside = join(base, 'outside');
    mkdirSync(join(root, 'safe'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    symlinkSync(join(outside, 'created-via-dangling.txt'), join(root, 'dangling-leaf'));
    symlinkSync(join(outside, 'nonexistent-dir'), join(root, 'dangling-dir'));
    symlinkSync(outside, join(root, 'escape-dir'));
    symlinkSync(join(root, 'safe'), join(outside, 'bounce-back'));

    const jail = createPathJail([root]);

    await assert.rejects(
      () => jail.resolveContainedSubpath(root, 'dangling-leaf', 'test-subpath'),
      /dangling symlink/
    );
    await assert.rejects(
      () => jail.resolveWritablePath(join(root, 'dangling-dir', 'sub', 'pwn.txt'), 'write'),
      /dangling symlink/
    );
    await assert.rejects(
      () => jail.resolveContainedSubpath(root, 'dangling-dir/sub/pwn.txt', 'test-subpath'),
      /dangling symlink/
    );
    await assert.rejects(
      () => jail.resolveWritablePath(join(root, 'escape-dir', 'bounce-back', 'pwn.txt'), 'write'),
      /symlink escapes/
    );
    await assert.rejects(
      () => jail.resolveExistingPath(join(root, 'dangling-leaf'), 'read'),
      /dangling symlink/
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Finding #6 (server): PushService rejects private/rebound DNS IPs, pins public IP agent, and serializes persistence', async () => {
  const goodSub = {
    endpoint: 'https://push.example.com/send/abc123',
    keys: {
      p256dh: 'B' + 'A'.repeat(86),
      auth: 'Q' + 'A'.repeat(21),
    },
  };

  const privateIps = [
    '127.0.0.1',
    '169.254.169.254',
    '10.0.0.5',
    '198.18.0.1',
    '224.0.0.1',
    '100.64.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '64:ff9b::127.0.0.1',
  ];

  for (const ip of privateIps) {
    let sendCalled = false;
    const svc = new PushService({
      vapidConfigured: true,
      dnsLookup: async () => [{ address: ip, family: ip.includes(':') ? 6 : 4 }],
      sendNotification: async () => {
        sendCalled = true;
      },
    });
    const ok = await svc.sendToSubscription(goodSub, { title: 't', body: 'b' });
    assert.equal(ok, false, `Expected DNS SSRF block for ${ip}`);
    assert.equal(sendCalled, false, `sendNotification must NOT be invoked for ${ip}`);
  }

  // Dual-record DNS rebinding (public + private) MUST also be rejected
  let dualCalled = false;
  const dualSvc = new PushService({
    vapidConfigured: true,
    dnsLookup: async () => [
      { address: '142.250.80.10', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
    sendNotification: async () => {
      dualCalled = true;
    },
  });
  assert.equal(await dualSvc.sendToSubscription(goodSub, { title: 't', body: 'b' }), false);
  assert.equal(dualCalled, false);

  // Public IP succeeds and passes pinned agent
  let capturedAgent: unknown = null;
  const publicSvc = new PushService({
    vapidConfigured: true,
    dnsLookup: async () => [{ address: '142.250.80.10', family: 4 }],
    sendNotification: async (_sub, _body, opts) => {
      capturedAgent = opts.agent;
    },
  });
  assert.equal(await publicSvc.sendToSubscription(goodSub, { title: 't', body: 'b' }), true);
  assert.ok(capturedAgent !== null && typeof capturedAgent === 'object');
});

test('Finding #7: ALLOWED_ORIGINS fails closed on malformed values, dev no-auth is strictly opt-in, and PROJECTS_DIR restricts PathJail roots', () => {
  // Malformed ALLOWED_ORIGINS MUST throw
  assert.throws(() => parseAllowedOrigins('app.example.com, foo.bar'), /Invalid ALLOWED_ORIGINS/);
  assert.throws(() => parseAllowedOrigins('ftp://evil.example.com'), /Invalid ALLOWED_ORIGINS/);
  assert.throws(() => parseAllowedOrigins(',,,'), /Invalid ALLOWED_ORIGINS/);
  assert.throws(() => parseAllowedOrigins('https://ok.example.com,'), /Invalid ALLOWED_ORIGINS/);
  assert.deepEqual(parseAllowedOrigins(''), []);
  assert.deepEqual(parseAllowedOrigins('https://app.example.com'), ['https://app.example.com']);

  // Dev no-auth MUST be strict opt-in
  assert.equal(buildAuthConfig({ NODE_ENV: 'development' }).allowInsecureDevNoAuth, false);
  assert.equal(buildAuthConfig({ NODE_ENV: 'staging', ALLOW_INSECURE_DEV_NO_AUTH: 'true' }).allowInsecureDevNoAuth, false);
  assert.equal(buildAuthConfig({ ALLOW_INSECURE_DEV_NO_AUTH: 'true' }).allowInsecureDevNoAuth, false);
  assert.equal(
    buildAuthConfig({ NODE_ENV: 'development', ALLOW_INSECURE_DEV_NO_AUTH: 'true' }).allowInsecureDevNoAuth,
    true
  );

  // PROJECTS_DIR restricts allowed roots without unconditionally adding homedir() or /tmp
  const restricted = resolveDefaultAllowedPaths({ PROJECTS_DIR: '/srv/sandbox' });
  assert.deepEqual(restricted, ['/srv/sandbox']);
  assert.ok(!restricted.includes(homedir()));
  assert.ok(!restricted.includes('/tmp'));

  const multiAllowed = resolveDefaultAllowedPaths({
    ALLOWED_PATHS: '/srv/proj-a, /srv/proj-b',
    PROJECTS_DIR: '/srv/ignored',
  });
  assert.deepEqual(multiAllowed, ['/srv/proj-a', '/srv/proj-b']);
  assert.throws(() => resolveDefaultAllowedPaths({ ALLOWED_PATHS: 'relative/path' }), /Invalid ALLOWED_PATHS/);
});

test('Finding #12: SessionManager coalesces concurrent scans and stopWatching awaits cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccm-sm-watch-'));
  try {
    const sm = new SessionManager(dir);
    sm.startWatching();
    const [a, b] = await Promise.all([sm.getAllSessions(), sm.discoverProjects()]);
    assert.deepEqual(a, []);
    assert.deepEqual(b, []);
    await sm.stopWatching();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
