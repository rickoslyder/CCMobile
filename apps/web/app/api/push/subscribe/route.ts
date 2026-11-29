import { NextRequest, NextResponse } from 'next/server';
import { addSubscription, verifyPushApiAuthorization } from '@/lib/push-subscriptions';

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

  try {
    const result = await addSubscription(body);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('[Push API] Subscribe error:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json(
      { error: 'Failed to process subscription' },
      { status: 500 }
    );
  }
}
