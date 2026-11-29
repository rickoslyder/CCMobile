import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIENT_MESSAGE_TYPES,
  LIMITS,
  PROCESS_LIFECYCLE_EVENTS,
  PROCESS_LIFECYCLE_STATES,
  QUEUE_ITEM_EVENTS,
  QUEUE_ITEM_STATES,
  SESSION_LIFECYCLE_EVENTS,
  SESSION_LIFECYCLE_STATES,
  WS_CONNECTION_STATES,
  classifyNormalizedPath,
  isCurrentGeneration,
  isMessageAuthorized,
  isNormalizedPathContained,
  isProcessTerminal,
  isQueueItemTerminal,
  isSessionTerminal,
  maskSensitiveUrl,
  parseClientMessage,
  parseServerMessage,
  processAcceptsInput,
  sanitizeMarkdownHref,
  transitionProcess,
  transitionQueueItem,
  transitionSession,
  transitionWsConnection,
  validateProjectId,
  validatePushSubscription,
  validateSessionId,
  validateWsUrl,
  wsCanSendAuthenticated,
} from '../index.ts';

test('canonical process, session, ws, and queue state machines enforce terminal absorption and invariants', () => {
  // Terminal absorption for process
  for (const state of PROCESS_LIFECYCLE_STATES) {
    if (isProcessTerminal(state)) {
      for (const ev of PROCESS_LIFECYCLE_EVENTS) {
        assert.equal(transitionProcess(state, ev), null, `${state} must absorb ${ev}`);
      }
    }
  }
  // Cannot jump idle -> running directly
  assert.equal(transitionProcess('idle', 'spawn_ok'), null);
  // Cannot sigkill without interrupting
  assert.equal(transitionProcess('running', 'sigkill'), null);
  assert.equal(transitionProcess('interrupting', 'sigkill'), 'interrupting');
  assert.equal(transitionProcess('interrupting', 'exit_err'), 'exited');
  // Only running accepts input
  for (const state of PROCESS_LIFECYCLE_STATES) {
    assert.equal(processAcceptsInput(state), state === 'running');
  }

  // Session terminal absorption
  for (const state of SESSION_LIFECYCLE_STATES) {
    if (isSessionTerminal(state)) {
      for (const ev of SESSION_LIFECYCLE_EVENTS) {
        assert.equal(transitionSession(state, ev), null);
      }
    }
  }

  // WS authenticated send gate & generation check
  for (const state of WS_CONNECTION_STATES) {
    assert.equal(wsCanSendAuthenticated(state), state === 'connected');
  }
  assert.equal(transitionWsConnection('disconnected', 'connect'), 'connecting');
  assert.equal(transitionWsConnection('connecting', 'socket_open'), 'authenticating');
  assert.equal(transitionWsConnection('authenticating', 'auth_ok'), 'connected');
  assert.equal(transitionWsConnection('authenticating', 'auth_fail'), 'disconnected');
  assert.equal(isCurrentGeneration(3, 3), true);
  assert.equal(isCurrentGeneration(3, 2), false);
  assert.equal(isCurrentGeneration(0, 0), false);

  // Queue terminal absorption
  for (const state of QUEUE_ITEM_STATES) {
    if (isQueueItemTerminal(state)) {
      for (const ev of QUEUE_ITEM_EVENTS) {
        assert.equal(transitionQueueItem(state, ev), null);
      }
    }
  }
  assert.equal(transitionQueueItem('sending', 'recover_inflight'), 'queued');
});

test('all client message types fail closed when unauthenticated', () => {
  for (const msgType of CLIENT_MESSAGE_TYPES) {
    assert.equal(isMessageAuthorized(false, msgType), false, `${msgType} must require auth`);
    assert.equal(isMessageAuthorized(true, msgType), true, `${msgType} must allow authenticated`);
  }
});

test('path boundary classifier blocks prefix collisions, NUL bytes, relative paths, and symlink escapes', () => {
  assert.equal(classifyNormalizedPath('/root/app', '/root/app'), 'exact_match');
  assert.equal(classifyNormalizedPath('/root/app', '/root/app/src/index.ts'), 'child_with_sep');
  assert.equal(classifyNormalizedPath('/root/app', '/root/app-evil/secret'), 'sibling_prefix_collision');
  assert.equal(classifyNormalizedPath('/root/app', '/etc/passwd'), 'outside');
  assert.equal(classifyNormalizedPath('/root/app', '/root/app/a\0b'), 'has_nul');
  assert.equal(classifyNormalizedPath('/root/app', 'relative/file.ts'), 'relative_input');
  assert.equal(classifyNormalizedPath('/root/app', '/root/app/link', true), 'symlink_escape');

  assert.equal(isNormalizedPathContained('/root/app', '/root/app'), true);
  assert.equal(isNormalizedPathContained('/root/app', '/root/app/file.ts'), true);
  assert.equal(isNormalizedPathContained('/root/app', '/root/app-evil/file.ts'), false);
  assert.equal(isNormalizedPathContained('/root/app', '/root/app/file.ts', true), false);
});

test('strict wire parsers reject malformed, prototype-polluted, flag-injected, and oversized payloads', () => {
  assert.equal(parseClientMessage(null).ok, false);
  assert.equal(parseClientMessage([]).ok, false);
  assert.equal(parseClientMessage(JSON.parse('{"type":"list-sessions","__proto__":{"polluted":true}}')).ok, false);
  assert.equal(parseClientMessage({ type: 'start', projectPath: '/tmp', resume: '--dangerously-skip-permissions' }).ok, false);
  assert.equal(parseClientMessage({ type: 'input', sessionId: '../etc', content: 'hi' }).ok, false);
  assert.equal(parseClientMessage({ type: 'input', sessionId: 'sess-1', content: 'x'.repeat(LIMITS.MAX_PROMPT_CHARS + 1) }).ok, false);
  assert.equal(parseClientMessage({ type: 'read-file', path: '/tmp/a\0b' }).ok, false);
  assert.equal(parseClientMessage({ type: 'git-diff', projectPath: '/tmp', file: '../secret' }).ok, false);
  assert.equal(parseClientMessage({ type: 'git-diff', projectPath: '/tmp', file: '/etc/passwd' }).ok, false);

  const okInput = parseClientMessage({
    type: 'input',
    sessionId: 'sess_123',
    content: 'hello',
    idempotencyKey: 'key-1',
  });
  assert.equal(okInput.ok, true);

  assert.equal(validateSessionId('abc-123'), 'abc-123');
  assert.equal(validateSessionId('-flag'), null);
  assert.equal(validateSessionId('a..b'), null);
  assert.equal(validateProjectId('-root-my-app'), '-root-my-app');
  assert.equal(validateProjectId('../escape'), null);

  assert.equal(parseServerMessage({ type: 'connected', version: '1.0.0' }).ok, true);
  assert.equal(parseServerMessage({ type: 'ack', idempotencyKey: 'k1', sessionId: 's1', duplicate: false }).ok, true);
  assert.equal(parseServerMessage({ type: 'output', sessionId: 's1', content: 123, stream: true }).ok, false);
});

test('URL, markdown href, and push subscription validators block XSS, credential leaks, and SSRF', () => {
  assert.equal(validateWsUrl('wss://cc.example.com/ws').ok, true);
  assert.equal(validateWsUrl('ws://localhost:8081').ok, true);
  assert.equal(validateWsUrl('javascript:alert(1)').ok, false);
  assert.equal(validateWsUrl('https://example.com').ok, false);
  assert.equal(validateWsUrl('wss://user:pass@example.com').ok, false);

  const masked = maskSensitiveUrl('wss://cc.example.com/ws?token=super-secret-value&foo=bar');
  assert.ok(!masked.includes('super-secret-value'));
  assert.ok(masked.includes('REDACTED'));

  assert.equal(sanitizeMarkdownHref('https://example.com/docs'), 'https://example.com/docs');
  assert.equal(sanitizeMarkdownHref('/relative/path'), '/relative/path');
  assert.equal(sanitizeMarkdownHref('#section'), '#section');
  assert.equal(sanitizeMarkdownHref('javascript:alert(1)'), undefined);
  assert.equal(sanitizeMarkdownHref('data:text/html,<script>alert(1)</script>'), undefined);
  assert.equal(sanitizeMarkdownHref('//evil.example.com/phish'), undefined);

  const goodKeys = {
    p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  };
  assert.equal(validatePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: goodKeys }).ok, true);
  assert.equal(validatePushSubscription({ endpoint: 'http://fcm.googleapis.com/fcm/send/abc', keys: goodKeys }).ok, false);
  assert.equal(validatePushSubscription({ endpoint: 'https://127.0.0.1/push', keys: goodKeys }).ok, false);
  assert.equal(validatePushSubscription({ endpoint: 'https://169.254.169.254/latest/meta-data', keys: goodKeys }).ok, false);
  assert.equal(validatePushSubscription({ endpoint: 'https://[::1]/push', keys: goodKeys }).ok, false);
  assert.equal(validatePushSubscription({ endpoint: 'https://[fc00::1]/push', keys: goodKeys }).ok, false);
  assert.equal(validatePushSubscription({ endpoint: 'https://localhost:8443/push', keys: goodKeys }).ok, false);
  assert.equal(validatePushSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'short', auth: 'bad' } }).ok, false);
});
