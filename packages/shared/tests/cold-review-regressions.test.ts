import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIMITS,
  classifyNormalizedPath,
  isNormalizedPathContained,
  isPrivateOrReservedIp,
  isQueueItemTerminal,
  isSessionTerminal,
  maskSensitiveUrl,
  messageMutatesState,
  messageRequiresPathJail,
  parseClientMessage,
  parseServerMessage,
  sanitizeMarkdownHref,
  transitionSession,
  validatePushEndpoint,
  validateRelativeGitFile,
} from '../index.ts';

test('Finding #2: validateRelativeGitFile rejects git pathspec magic, flags, and dot segments', () => {
  const rejected = [
    ':(top)outside-secret.txt',
    ':!secret.txt',
    ':/secret.txt',
    ':(icase)README.md',
    ':',
    '-u',
    '--no-index',
    '.',
    './foo.ts',
    'a/./b.ts',
    '../outside.txt',
    'a/../b.ts',
    '/abs/path.ts',
  ];
  for (const bad of rejected) {
    assert.equal(validateRelativeGitFile(bad), null, `Expected reject for "${bad}"`);
    assert.equal(
      parseClientMessage({ type: 'git-diff', projectPath: '/workspace', file: bad }).ok,
      false,
      `Expected parseClientMessage reject for git-diff file "${bad}"`
    );
  }

  for (const good of ['README.md', 'src/server.ts', 'apps/web/app/page.tsx', '.gitignore']) {
    assert.equal(validateRelativeGitFile(good), good, `Expected accept for "${good}"`);
  }
});

test('Finding #5: isNormalizedPathContained rejects unnormalized .. and . path segments', () => {
  assert.equal(classifyNormalizedPath('/workspace', '/workspace/../etc/passwd'), 'unnormalized_segment');
  assert.equal(isNormalizedPathContained('/workspace', '/workspace/../etc/passwd'), false);
  assert.equal(isNormalizedPathContained('/workspace', '/workspace/..'), false);
  assert.equal(isNormalizedPathContained('/workspace', '/workspace/.'), false);
  assert.equal(isNormalizedPathContained('/workspace', '/workspace/./ok.txt'), false);
  assert.equal(isNormalizedPathContained('/workspace/..', '/workspace/ok.txt'), false);

  // Legitimate dotfiles and names containing double dots remain allowed
  assert.equal(isNormalizedPathContained('/workspace', '/workspace/.env'), true);
  assert.equal(isNormalizedPathContained('/workspace', '/workspace/a..b/file.txt'), true);
});

test('Finding #6: validatePushEndpoint & isPrivateOrReservedIp block trailing-dot, IPv4-compat/NAT64 IPv6, benchmark, multicast, CGNAT, and 0/8 SSRF', () => {
  const blockedEndpoints = [
    'https://localhost./push',
    'https://foo.localhost./push',
    'https://foo.local./push',
    'https://metadata.google.internal./computeMetadata/v1/',
    'https://metadata/computeMetadata/v1/',
    'https://redis/push',
    'https://[::127.0.0.1]/push',
    'https://[::7f00:1]/push',
    'https://[64:ff9b::127.0.0.1]/push',
    'https://[64:ff9b:1::1]/push',
    'https://[ff02::1]/push',
    'https://[2001:db8::1]/push',
    'https://[2001::1]/push',
    'https://[2002:7f00:1::1]/push',
    'https://[100::1]/push',
    'https://198.18.0.1/push',
    'https://198.19.255.254/push',
    'https://224.0.0.1/push',
    'https://240.0.0.1/push',
    'https://100.64.0.1/push',
    'https://100.127.255.254/push',
    'https://0.0.0.1/push',
    'https://0.12.34.56/push',
  ];

  for (const endpoint of blockedEndpoints) {
    assert.equal(
      validatePushEndpoint(endpoint).ok,
      false,
      `Expected SSRF endpoint rejected: ${endpoint}`
    );
  }

  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('0.1.2.3'), true);
  assert.equal(isPrivateOrReservedIp('100.64.0.1'), true);
  assert.equal(isPrivateOrReservedIp('198.18.0.1'), true);
  assert.equal(isPrivateOrReservedIp('224.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('::7f00:1'), true);
  assert.equal(isPrivateOrReservedIp('64:ff9b::7f00:1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('fe80::1%eth0'), true);
  assert.equal(isPrivateOrReservedIp('not-an-ip'), true);

  // Globally routable IPs & legitimate push endpoints pass
  assert.equal(isPrivateOrReservedIp('142.250.80.10'), false);
  assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
  assert.equal(validatePushEndpoint('https://fcm.googleapis.com/fcm/send/token-123').ok, true);
  assert.equal(validatePushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc').ok, true);
});

test('Finding #8 & #9: live-exported policy helpers and error frame idempotencyKey round-trip cleanly', () => {
  assert.equal(messageRequiresPathJail('start'), true);
  assert.equal(messageRequiresPathJail('read-file'), true);
  assert.equal(messageRequiresPathJail('write-file'), true);
  assert.equal(messageRequiresPathJail('list-files'), true);
  assert.equal(messageRequiresPathJail('git-status'), true);
  assert.equal(messageRequiresPathJail('git-diff'), true);
  assert.equal(messageRequiresPathJail('ping'), false);

  assert.equal(messageMutatesState('input'), true);
  assert.equal(messageMutatesState('write-file'), true);
  assert.equal(messageMutatesState('read-file'), false);

  assert.equal(transitionSession('detached', 'attach'), 'attached');
  assert.equal(transitionSession('closing', 'attach'), null);
  assert.equal(isSessionTerminal('closed'), true);
  assert.equal(isQueueItemTerminal('failed'), true);
  assert.equal(isQueueItemTerminal('queued'), false);

  const errWithKey = parseServerMessage({
    type: 'error',
    message: 'Session not found',
    code: 'NOT_FOUND',
    idempotencyKey: 'idem-err-1',
  });
  assert.equal(errWithKey.ok, true);
  if (errWithKey.ok && errWithKey.value.type === 'error') {
    assert.equal(errWithKey.value.idempotencyKey, 'idem-err-1');
  }
  assert.equal(
    parseServerMessage({ type: 'error', message: 'bad', idempotencyKey: 123 }).ok,
    false
  );
});

test('Finding #12: sanitizeMarkdownHref blocks backslash URLs, maskSensitiveUrl is case-insensitive, and MAX_FILE_WRITE_BYTES <= MAX_WS_PAYLOAD_BYTES', () => {
  assert.equal(sanitizeMarkdownHref('/\\evil.com'), undefined);
  assert.equal(sanitizeMarkdownHref('/\\evil.com/phish'), undefined);
  assert.equal(sanitizeMarkdownHref('/safe\\..\\evil'), undefined);
  assert.equal(sanitizeMarkdownHref('/safe/path'), '/safe/path');

  const maskedUpper = maskSensitiveUrl('wss://cc.example.com/ws?Token=secret123&Auth=bearer-xyz&Api_Key=k999&safe=ok');
  assert.ok(!maskedUpper.includes('secret123'));
  assert.ok(!maskedUpper.includes('bearer-xyz'));
  assert.ok(!maskedUpper.includes('k999'));
  assert.ok(maskedUpper.includes('safe=ok'));

  assert.ok(
    LIMITS.MAX_FILE_WRITE_BYTES <= LIMITS.MAX_WS_PAYLOAD_BYTES,
    `MAX_FILE_WRITE_BYTES (${LIMITS.MAX_FILE_WRITE_BYTES}) must not exceed MAX_WS_PAYLOAD_BYTES (${LIMITS.MAX_WS_PAYLOAD_BYTES})`
  );
});
