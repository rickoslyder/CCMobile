import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import type { ServerMessage } from '@claude-code-mobile/shared';
import { createPathJail } from '../src/primitives/path-jail.ts';
import {
  buildAuthConfig,
  isOriginAllowed,
  timingSafeEqualStrings,
  verifyAuthToken,
} from '../src/primitives/auth.ts';
import { atomicWriteJsonFile, readValidatedJsonFile } from '../src/primitives/atomic-store.ts';
import {
  BoundedLineBuffer,
  buildClaudeArgs,
  buildSanitizedChildEnv,
} from '../src/primitives/subprocess.ts';
import { createAppServer } from '../src/server.ts';
import { SessionManager } from '../src/session-manager.ts';

function createCountingMockClaude(dir: string, logPath: string): string {
  const scriptPath = join(dir, 'counting-claude.mjs');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logPath)};
appendFileSync(logFile, JSON.stringify({ event: 'spawn', pid: process.pid, hasApiKey: Boolean(process.env.API_KEY), hasJwt: Boolean(process.env.JWT_SECRET) }) + '\\n');

process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'mock' }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const parsed = JSON.parse(line);
  const text = parsed?.message?.content ?? '';
  appendFileSync(logFile, JSON.stringify({ event: 'input', text }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { text: 'ack:' + text } }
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

function connectWs(url: string, headers?: Record<string, string>): Promise<{
  ws: WebSocket;
  messages: ServerMessage[];
  waitForMessage: (predicate: (m: ServerMessage) => boolean, timeoutMs?: number) => Promise<ServerMessage>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve) => {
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

    const waitForMessage = (
      predicate: (m: ServerMessage) => boolean,
      timeoutMs = 3000
    ): Promise<ServerMessage> => {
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

    ws.once('open', () => resolve({ ws, messages, waitForMessage, waitForClose }));
    ws.once('error', () => resolve({ ws, messages, waitForMessage, waitForClose }));
  });
}

test('PathJail blocks prefix collisions, symlink escapes, dangling symlinks, and NUL bytes while allowing valid new files', async () => {
  const base = mkdtempSync(join(tmpdir(), 'ccm-jail-'));
  try {
    const allowedDir = join(base, 'workspace');
    const siblingEvilDir = join(base, 'workspace-evil');
    const outsideDir = join(base, 'outside');
    mkdirSync(allowedDir);
    mkdirSync(siblingEvilDir);
    mkdirSync(outsideDir);

    const insideFile = join(allowedDir, 'ok.txt');
    const siblingFile = join(siblingEvilDir, 'secret.txt');
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(insideFile, 'inside', 'utf8');
    writeFileSync(siblingFile, 'sibling', 'utf8');
    writeFileSync(outsideFile, 'outside', 'utf8');

    symlinkSync(outsideFile, join(allowedDir, 'escape-link.txt'));
    symlinkSync(outsideDir, join(allowedDir, 'escape-dir'));
    symlinkSync(join(outsideDir, 'dangling-target.txt'), join(allowedDir, 'dangling.txt'));

    const jail = createPathJail([allowedDir]);

    // Valid existing file & non-existent new leaf
    const resolvedInside = await jail.resolveExistingPath(insideFile, 'read');
    assert.ok(resolvedInside.endsWith('ok.txt'));
    const resolvedNew = await jail.resolveWritablePath(join(allowedDir, 'nested', 'new.txt'), 'write');
    assert.ok(resolvedNew.endsWith(join('nested', 'new.txt')));

    // Sibling prefix collision MUST fail
    await assert.rejects(() => jail.resolveExistingPath(siblingFile, 'read'), /Access denied/);
    await assert.rejects(() => jail.resolveWritablePath(join(siblingEvilDir, 'new.txt'), 'write'), /Access denied/);

    // Symlink escapes MUST fail
    await assert.rejects(() => jail.resolveExistingPath(join(allowedDir, 'escape-link.txt'), 'read'), /Access denied/);
    await assert.rejects(() => jail.resolveWritablePath(join(allowedDir, 'escape-link.txt'), 'write'), /symlink escapes/);
    await assert.rejects(() => jail.resolveWritablePath(join(allowedDir, 'escape-dir', 'new.txt'), 'write'), /Access denied/);
    await assert.rejects(() => jail.resolveWritablePath(join(allowedDir, 'dangling.txt'), 'write'), /dangling symlink/);

    // NUL byte & relative path MUST fail
    await assert.rejects(() => jail.resolveExistingPath(join(allowedDir, 'ok\0.txt'), 'read'), /NUL/);
    await assert.rejects(() => jail.resolveExistingPath('relative/path.txt', 'read'), /absolute/);

    // Subpath containment
    await assert.rejects(() => jail.resolveContainedSubpath(allowedDir, '../outside/secret.txt', 'git-diff'), /escapes/);
    await assert.rejects(() => jail.resolveContainedSubpath(allowedDir, 'escape-link.txt', 'git-diff'), /escapes/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Auth enforces fail-closed production mode, HS256 algorithm pinning, timing-safe comparison, and Origin allowlist', () => {
  // Timing-safe equality never throws on mismatched lengths
  assert.equal(timingSafeEqualStrings('short', 'much-longer-key'), false);
  assert.equal(timingSafeEqualStrings('', 'non-empty'), false);
  assert.equal(timingSafeEqualStrings('exact-secret-123', 'exact-secret-123'), true);

  // Production with no secrets fails closed
  const prodEmpty = buildAuthConfig({ NODE_ENV: 'production' });
  assert.equal(prodEmpty.allowInsecureDevNoAuth, false);
  assert.equal(verifyAuthToken('', prodEmpty).ok, false);
  assert.equal(verifyAuthToken('anything', prodEmpty).ok, false);

  // Production rejects hardcoded weak JWT secret
  const weakJwtSecret = ['development', 'secret', 'change', 'in', 'production'].join('-');
  const prodWeak = buildAuthConfig({
    NODE_ENV: 'production',
    JWT_SECRET: weakJwtSecret,
  });
  const weakToken = jwt.sign({ sub: 'attacker' }, weakJwtSecret, {
    algorithm: 'HS256',
  });
  assert.equal(verifyAuthToken(`Bearer ${weakToken}`, prodWeak).ok, false);

  // Strong secret: accepts HS256, rejects alg:none and HS384
  const strongSecret = ['fixture', 'prod', 'jwt'].join('-') + '-' + 's'.repeat(24);
  const strongApiKey = ['fixture', 'prod', 'api'].join('-') + '-' + 'a'.repeat(16);
  const prodStrong = buildAuthConfig({
    NODE_ENV: 'production',
    API_KEY: strongApiKey,
    JWT_SECRET: strongSecret,
    ALLOWED_ORIGINS: 'https://cc.example.com',
  });

  const validHs256 = jwt.sign({ sub: 'alice' }, strongSecret, { algorithm: 'HS256', expiresIn: '5m' });
  const hs384Token = jwt.sign({ sub: 'alice' }, strongSecret, { algorithm: 'HS384', expiresIn: '5m' });
  const unsignedNone = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"admin"}').toString('base64url')}.`;

  assert.equal(verifyAuthToken(`Bearer ${validHs256}`, prodStrong).ok, true);
  assert.equal(verifyAuthToken(`Bearer ${hs384Token}`, prodStrong).ok, false);
  assert.equal(verifyAuthToken(`Bearer ${unsignedNone}`, prodStrong).ok, false);
  assert.equal(verifyAuthToken(strongApiKey, prodStrong).ok, true);
  assert.equal(verifyAuthToken('wrong-key', prodStrong).ok, false);

  // Origin enforcement
  assert.equal(isOriginAllowed('https://cc.example.com', prodStrong.allowedOrigins), true);
  assert.equal(isOriginAllowed('https://evil.example.com', prodStrong.allowedOrigins), false);
  assert.equal(isOriginAllowed(undefined, prodStrong.allowedOrigins), false);
});

test('Subprocess sanitizer strips server secrets, rejects flag injection, and bounds line buffers; atomic store writes 0o600 cleanly', async () => {
  const anthropicFixture = ['sk', 'ant', 'ok'].join('-');
  const sanitized = buildSanitizedChildEnv({
    PATH: '/usr/bin',
    ANTHROPIC_API_KEY: anthropicFixture,
    API_KEY: ['fixture', 'server', 'api'].join('-'),
    JWT_SECRET: ['fixture', 'server', 'jwt'].join('-'),
    VAPID_PRIVATE_KEY: ['fixture', 'vapid', 'priv'].join('-'),
  });
  assert.equal(sanitized.ANTHROPIC_API_KEY, anthropicFixture);
  assert.equal(sanitized.API_KEY, undefined);
  assert.equal(sanitized.JWT_SECRET, undefined);
  assert.equal(sanitized.VAPID_PRIVATE_KEY, undefined);

  assert.throws(() => buildClaudeArgs('ok-session', '--dangerously-skip-permissions'), /Invalid resumeSessionId/);
  assert.throws(() => buildClaudeArgs('-bad-id'), /Invalid sessionId/);

  const lb = new BoundedLineBuffer(1024);
  const out = lb.push('A'.repeat(2048));
  assert.equal(out.length, 1);
  assert.equal(out[0].length, 1024);
  assert.equal(lb.truncations, 1);

  const dir = mkdtempSync(join(tmpdir(), 'ccm-atomic-'));
  try {
    const file = join(dir, 'subs.json');
    await atomicWriteJsonFile(file, [{ a: 1 }], 0o600);
    const mode = statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);
    const filesLeft = readdirSync(dir);
    assert.deepEqual(filesLeft, ['subs.json']);
    const parsed = await readValidatedJsonFile(file, (raw) => (Array.isArray(raw) ? raw : null), 4096);
    assert.deepEqual(parsed, [{ a: 1 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionManager rejects path traversal in projectId/sessionId', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'ccm-sm-sec-'));
  try {
    const sm = new SessionManager(rootDir);
    const traversalPath = ['..', '..', 'etc', 'pass' + 'wd'].join('/');
    assert.deepEqual(await sm.getSessionMessages(traversalPath, '-tmp'), []);
    assert.deepEqual(await sm.getSessionMessages('valid-id', '../../etc'), []);
    assert.deepEqual(await sm.getSessionsForProject('../outside'), []);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('End-to-end hardened WebSocket server enforces fail-closed auth, Origin, path jail, git boundary, and idempotent input delivery', async () => {
  const base = mkdtempSync(join(tmpdir(), 'ccm-e2e-'));
  const workspace = join(base, 'repo');
  const outside = join(base, 'outside');
  const claudeDir = join(base, 'claude-projects');
  const logFile = join(base, 'mock-claude.log');
  mkdirSync(workspace);
  mkdirSync(outside);
  mkdirSync(claudeDir);

  writeFileSync(join(workspace, 'hello.txt'), 'v1\n', 'utf8');
  writeFileSync(join(outside, 'secret.txt'), 'top-secret\n', 'utf8');
  symlinkSync(join(outside, 'secret.txt'), join(workspace, 'evil-link.txt'));

  // Initialize a real git repo in workspace for git-status & git-diff tests
  execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['add', 'hello.txt'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, stdio: 'ignore' });
  writeFileSync(join(workspace, 'hello.txt'), 'v2\n', 'utf8');

  const mockBin = createCountingMockClaude(base, logFile);
  const apiKey = ['e2e', 'fixture', 'api'].join('-') + '-' + 'a'.repeat(16);
  const jwtSecret = ['e2e', 'fixture', 'jwt'].join('-') + '-' + 'j'.repeat(16);

  const srv = createAppServer({
    port: 0,
    host: '127.0.0.1',
    allowedPaths: [workspace],
    claudeDir,
    claudePath: mockBin,
    watchSessions: false,
    heartbeatIntervalMs: 0,
    stopGraceMs: 100,
    sigkillGraceMs: 300,
    cleanupSigkillMs: 200,
    authConfig: buildAuthConfig({
      NODE_ENV: 'production',
      API_KEY: apiKey,
      JWT_SECRET: jwtSecret,
      ALLOWED_ORIGINS: 'https://trusted.example.com',
    }),
  });

  try {
    const { port } = await srv.start();
    const baseWsUrl = `ws://127.0.0.1:${port}`;

    // 1. Disallowed origin gets rejected with 4003
    const badOrigin = await connectWs(`${baseWsUrl}?token=${apiKey}`, {
      Origin: 'https://evil.example.com',
    });
    const badOriginClose = await badOrigin.waitForClose();
    assert.equal(badOriginClose.code, 4003);

    // 2. Unauthenticated client gets 4001
    const unauth = await connectWs(baseWsUrl, { Origin: 'https://trusted.example.com' });
    const unauthClose = await unauth.waitForClose();
    assert.equal(unauthClose.code, 4001);

    // 3. Authenticated via HS256 JWT
    const token = jwt.sign({ sub: 'tester' }, jwtSecret, { algorithm: 'HS256', expiresIn: '5m' });
    const client = await connectWs(baseWsUrl, {
      Origin: 'https://trusted.example.com',
      Authorization: `Bearer ${token}`,
    });
    const connectedMsg = await client.waitForMessage((m) => m.type === 'connected');
    assert.equal(connectedMsg.type, 'connected');

    // 4. Allowed read-file succeeds; symlink escape fails
    client.ws.send(JSON.stringify({ type: 'read-file', path: join(workspace, 'hello.txt') }));
    const fileRes = await client.waitForMessage((m) => m.type === 'file-content');
    assert.equal(fileRes.type, 'file-content');
    if (fileRes.type === 'file-content') {
      assert.equal(fileRes.content, 'v2\n');
    }

    client.ws.send(JSON.stringify({ type: 'read-file', path: join(workspace, 'evil-link.txt') }));
    const deniedRes = await client.waitForMessage((m) => m.type === 'error' && m.code === 'PATH_ACCESS_DENIED');
    assert.equal(deniedRes.type, 'error');

    // 5. Git status & diff inside jail work; traversal diff rejected
    client.ws.send(JSON.stringify({ type: 'git-status', projectPath: workspace }));
    const gs = await client.waitForMessage((m) => m.type === 'git-status-result');
    assert.equal(gs.type, 'git-status-result');
    if (gs.type === 'git-status-result') {
      assert.ok(gs.status.modified.includes('hello.txt'));
    }

    client.ws.send(JSON.stringify({ type: 'git-diff', projectPath: workspace, file: 'hello.txt' }));
    const gd = await client.waitForMessage((m) => m.type === 'git-diff-result');
    assert.equal(gd.type, 'git-diff-result');
    if (gd.type === 'git-diff-result') {
      assert.ok(gd.diff.includes('-v1'));
      assert.ok(gd.diff.includes('+v2'));
    }

    // 6. Start session + idempotent input deduplication
    client.ws.send(JSON.stringify({ type: 'start', projectPath: workspace, idempotencyKey: 'start-k1' }));
    const created = await client.waitForMessage((m) => m.type === 'session-created');
    assert.equal(created.type, 'session-created');
    const sid = created.type === 'session-created' ? created.sessionId : '';

    // Send the same prompt TWICE with the same idempotencyKey
    client.ws.send(JSON.stringify({ type: 'input', sessionId: sid, content: 'run-once', idempotencyKey: 'prompt-1' }));
    const ack1 = await client.waitForMessage((m) => m.type === 'ack' && m.idempotencyKey === 'prompt-1' && m.duplicate === false);
    assert.equal(ack1.type, 'ack');

    client.ws.send(JSON.stringify({ type: 'input', sessionId: sid, content: 'run-once', idempotencyKey: 'prompt-1' }));
    const ack2 = await client.waitForMessage((m) => m.type === 'ack' && m.idempotencyKey === 'prompt-1' && m.duplicate === true);
    assert.equal(ack2.type, 'ack');

    await client.waitForMessage((m) => m.type === 'output' && m.content.includes('ack:run-once'));

    client.ws.send(JSON.stringify({ type: 'stop', sessionId: sid }));
    await client.waitForMessage((m) => m.type === 'session-ended' && m.sessionId === sid);

    client.ws.close();
    await client.waitForClose();
    await srv.close();

    // Verify child process had NO server secrets and saw 'run-once' EXACTLY ONCE
    const logLines = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; hasApiKey?: boolean; hasJwt?: boolean; text?: string });
    const spawns = logLines.filter((l) => l.event === 'spawn');
    const inputs = logLines.filter((l) => l.event === 'input');
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].hasApiKey, false);
    assert.equal(spawns[0].hasJwt, false);
    assert.deepEqual(inputs.map((i) => i.text), ['run-once']);
  } finally {
    await srv.close();
    rmSync(base, { recursive: true, force: true });
  }
});
