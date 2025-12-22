import { NextRequest, NextResponse } from 'next/server';
import { removeSubscription } from '@/lib/push-subscriptions';

export async function POST(request: NextRequest) {
  try {
    const { endpoint } = await request.json();

    if (!endpoint) {
      return NextResponse.json(
        { error: 'Missing endpoint' },
        { status: 400 }
      );
    }

    // Remove subscription
    removeSubscription(endpoint);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('[Push API] Unsubscribe error:', error);
    return NextResponse.json(
      { error: 'Failed to process unsubscription' },
      { status: 500 }
    );
  }
}
