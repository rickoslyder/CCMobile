// In-memory storage for push subscriptions (use Redis/DB in production)
export const subscriptions = new Map<string, PushSubscriptionJSON>();

export function addSubscription(subscription: PushSubscriptionJSON): void {
  if (subscription.endpoint) {
    subscriptions.set(subscription.endpoint, subscription);
    console.log('[Push] Added subscription:', subscription.endpoint);
  }
}

export function removeSubscription(endpoint: string): void {
  subscriptions.delete(endpoint);
  console.log('[Push] Removed subscription:', endpoint);
}

export function getSubscriptions(): PushSubscriptionJSON[] {
  return Array.from(subscriptions.values());
}
