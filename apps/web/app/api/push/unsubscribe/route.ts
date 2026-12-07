import { NextRequest, NextResponse } from 'next/server';
import { isPlainObject } from '@claude-code-mobile/shared';
import { removeSubscription, verifyPushApiAuthorization } from '@/lib/push-subscriptions';

export async function POST(request: NextRequest) {
  const auth = verifyPushApiAuthorization(request.headers);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  if (!isPlainObject(body) || typeof body.endpoint !== 'string') {
    return NextResponse.json({ error: 'Missing endpoint' }, { status: 400 });
  }

  try {
    const result = await removeSubscription(body.endpoint);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('[Push API] Unsubscribe error:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json(
      { error: 'Failed to process unsubscription' },
      { status: 500 }
    );
  }
}
