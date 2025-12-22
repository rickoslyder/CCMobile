import webpush from 'web-push';

interface PushSubscription {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export class PushService {
  private subscriptions: Map<string, PushSubscription> = new Map();
  private isConfigured: boolean = false;

  constructor() {
    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    const vapidEmail = process.env.VAPID_EMAIL;

    if (vapidPublicKey && vapidPrivateKey && vapidEmail) {
      webpush.setVapidDetails(
        `mailto:${vapidEmail}`,
        vapidPublicKey,
        vapidPrivateKey
      );
      this.isConfigured = true;
      console.log('[PushService] VAPID configured');
    } else {
      console.log('[PushService] VAPID not configured - push notifications disabled');
    }
  }

  /**
   * Register a subscription
   */
  addSubscription(subscription: PushSubscription): void {
    this.subscriptions.set(subscription.endpoint, subscription);
    console.log(`[PushService] Added subscription: ${subscription.endpoint}`);
  }

  /**
   * Remove a subscription
   */
  removeSubscription(endpoint: string): void {
    this.subscriptions.delete(endpoint);
    console.log(`[PushService] Removed subscription: ${endpoint}`);
  }

  /**
   * Send notification to a specific subscription
   */
  async sendToSubscription(
    subscription: PushSubscription,
    payload: {
      title: string;
      body: string;
      url?: string;
      sessionId?: string;
    }
  ): Promise<boolean> {
    if (!this.isConfigured) {
      console.log('[PushService] Cannot send - not configured');
      return false;
    }

    try {
      await webpush.sendNotification(
        subscription,
        JSON.stringify(payload)
      );
      console.log(`[PushService] Sent notification to ${subscription.endpoint}`);
      return true;
    } catch (error: unknown) {
      const err = error as { statusCode?: number };
      console.error('[PushService] Failed to send:', error);

      // Remove invalid subscriptions
      if (err.statusCode === 410 || err.statusCode === 404) {
        this.removeSubscription(subscription.endpoint);
      }

      return false;
    }
  }

  /**
   * Send notification to all subscriptions
   */
  async broadcast(payload: {
    title: string;
    body: string;
    url?: string;
    sessionId?: string;
  }): Promise<number> {
    if (!this.isConfigured) {
      return 0;
    }

    let sent = 0;

    for (const subscription of this.subscriptions.values()) {
      const success = await this.sendToSubscription(subscription, payload);
      if (success) sent++;
    }

    console.log(`[PushService] Broadcast sent to ${sent}/${this.subscriptions.size} subscriptions`);
    return sent;
  }

  /**
   * Notify when a task/session completes
   */
  async notifyTaskComplete(
    sessionId: string,
    projectName: string
  ): Promise<void> {
    await this.broadcast({
      title: 'Claude Code',
      body: `Task completed in ${projectName}`,
      url: `/session/${sessionId}`,
      sessionId,
    });
  }

  /**
   * Notify on error
   */
  async notifyError(
    sessionId: string,
    errorMessage: string
  ): Promise<void> {
    await this.broadcast({
      title: 'Claude Code Error',
      body: errorMessage,
      url: `/session/${sessionId}`,
      sessionId,
    });
  }

  /**
   * Get subscription count
   */
  get subscriptionCount(): number {
    return this.subscriptions.size;
  }
}
