import { NextRequest, NextResponse } from 'next/server';
import { addSubscription } from '@/lib/push-subscriptions';

export async function POST(request: NextRequest) {
  try {
    const subscription = await request.json() as PushSubscriptionJSON;

    if (!subscription.endpoint) {
      return NextResponse.json(
        { error: 'Invalid subscription: missing endpoint' },
        { status: 400 }
      );
    }

    // Store subscription
    addSubscription(subscription);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('[Push API] Subscribe error:', error);
    return NextResponse.json(
      { error: 'Failed to process subscription' },
      { status: 500 }
    );
  }
}
