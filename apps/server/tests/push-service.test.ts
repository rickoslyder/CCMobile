import test from 'node:test';
import assert from 'node:assert/strict';
import { PushService } from '../src/push-service.ts';

test('PushService tracks subscriptions and no-ops safely when VAPID is unconfigured', async () => {
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevEmail = process.env.VAPID_EMAIL;
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_EMAIL;

  try {
    const svc = new PushService();
    assert.equal(svc.subscriptionCount, 0);

    svc.addSubscription({
      endpoint: 'https://fcm.googleapis.com/fcm/send/example-token-1',
      keys: {
        p256dh: 'B' + 'A'.repeat(86),
        auth: 'Q' + 'A'.repeat(21),
      },
    });
    assert.equal(svc.subscriptionCount, 1);

    const sent = await svc.broadcast({ title: 'Test', body: 'Hello' });
    assert.equal(sent, 0);

    svc.removeSubscription('https://fcm.googleapis.com/fcm/send/example-token-1');
    assert.equal(svc.subscriptionCount, 0);
  } finally {
    if (prevPub !== undefined) process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv !== undefined) process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevEmail !== undefined) process.env.VAPID_EMAIL = prevEmail;
  }
});
