import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { POST as subscribePOST } from '../app/api/push/subscribe/route';
import { POST as unsubscribePOST } from '../app/api/push/unsubscribe/route';
import { subscriptions, getSubscriptions } from '../lib/push-subscriptions';

test('push subscribe and unsubscribe routes manage valid subscriptions and reject missing endpoints', async () => {
  subscriptions.clear();

  const endpoint = 'https://fcm.googleapis.com/fcm/send/test-sub-12345';
  const subPayload = {
    endpoint,
    keys: {
      p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
      auth: 'tBHItJI5svbpez7KI4CCXg',
    },
  };

  const badReq = new NextRequest('http://localhost:3000/api/push/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  const badRes = await subscribePOST(badReq);
  assert.equal(badRes.status, 400);

  const okReq = new NextRequest('http://localhost:3000/api/push/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(subPayload),
  });
  const okRes = await subscribePOST(okReq);
  assert.equal(okRes.status, 200);
  assert.equal(getSubscriptions().length, 1);

  const unsubReq = new NextRequest('http://localhost:3000/api/push/unsubscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint }),
  });
  const unsubRes = await unsubscribePOST(unsubReq);
  assert.equal(unsubRes.status, 200);
  assert.equal(getSubscriptions().length, 0);
});
