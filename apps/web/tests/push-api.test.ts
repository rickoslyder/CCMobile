import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { POST as subscribePOST } from '../app/api/push/subscribe/route';
import { POST as unsubscribePOST } from '../app/api/push/unsubscribe/route';
import { subscriptions, getSubscriptions } from '../lib/push-subscriptions';

test('push subscribe and unsubscribe routes validate payloads, enforce auth, block SSRF, and persist atomically', async () => {
  subscriptions.clear();
  const prevSecret = process.env.PUSH_API_SECRET;
  const prevApiKey = process.env.API_KEY;
  const prevStore = process.env.PUSH_SUBSCRIPTIONS_FILE;
  const tmpDir = mkdtempSync(join(tmpdir(), 'ccm-push-web-'));
  const storeFile = join(tmpDir, 'push-subs.json');

  try {
    process.env.PUSH_API_SECRET = 'push-test-secret-0123456789abcdef';
    process.env.PUSH_SUBSCRIPTIONS_FILE = storeFile;

    const endpoint = 'https://fcm.googleapis.com/fcm/send/test-sub-12345';
    const subPayload = {
      endpoint,
      keys: {
        p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
    };

    // 1. Unauthenticated request rejected with 401
    const unauthReq = new NextRequest('http://localhost:3000/api/push/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(subPayload),
    });
    assert.equal((await subscribePOST(unauthReq)).status, 401);

    const authHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.PUSH_API_SECRET}`,
    };

    // 2. Malformed JSON returns 400 (never 500)
    const malformedReq = new NextRequest('http://localhost:3000/api/push/subscribe', {
      method: 'POST',
      headers: authHeaders,
      body: '{not-valid-json',
    });
    assert.equal((await subscribePOST(malformedReq)).status, 400);

    // 3. SSRF endpoint blocked with 400
    const ssrfReq = new NextRequest('http://localhost:3000/api/push/subscribe', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ ...subPayload, endpoint: 'https://169.254.169.254/latest/meta-data' }),
    });
    assert.equal((await subscribePOST(ssrfReq)).status, 400);

    // 4. Missing endpoint returns 400
    const missingReq = new NextRequest('http://localhost:3000/api/push/subscribe', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal((await subscribePOST(missingReq)).status, 400);

    // 5. Valid authenticated subscribe succeeds and persists with 0o600
    const okReq = new NextRequest('http://localhost:3000/api/push/subscribe', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(subPayload),
    });
    assert.equal((await subscribePOST(okReq)).status, 200);
    assert.equal(getSubscriptions().length, 1);
    assert.equal(statSync(storeFile).mode & 0o777, 0o600);
    assert.ok(readFileSync(storeFile, 'utf8').includes(endpoint));

    // 6. Unsubscribe removes subscription
    const unsubReq = new NextRequest('http://localhost:3000/api/push/unsubscribe', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ endpoint }),
    });
    assert.equal((await unsubscribePOST(unsubReq)).status, 200);
    assert.equal(getSubscriptions().length, 0);
  } finally {
    if (prevSecret === undefined) delete process.env.PUSH_API_SECRET;
    else process.env.PUSH_API_SECRET = prevSecret;
    if (prevApiKey === undefined) delete process.env.API_KEY;
    else process.env.API_KEY = prevApiKey;
    if (prevStore === undefined) delete process.env.PUSH_SUBSCRIPTIONS_FILE;
    else process.env.PUSH_SUBSCRIPTIONS_FILE = prevStore;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
