import webpush from 'web-push';
import {
  LIMITS,
  validatePushEndpoint,
  validatePushSubscription,
  type ValidatedPushSubscription,
} from '@claude-code-mobile/shared';
import { atomicWriteJsonFile, readValidatedJsonFile } from './primitives/atomic-store.js';

export interface PushServiceOptions {
  storePath?: string;
  maxSubscriptions?: number;
}

function getHttpStatusCode(error: unknown): number | undefined {
  if (
    error &&
    typeof error === 'object' &&
    'statusCode' in error &&
    typeof error.statusCode === 'number'
  ) {
    return error.statusCode;
  }
  return undefined;
}

function maskEndpointForLog(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    return `${parsed.origin}/...(${endpoint.length} chars)`;
  } catch {
    return '[invalid-endpoint]';
  }
}

export class PushService {
  private readonly subscriptions = new Map<string, ValidatedPushSubscription>();
  private readonly maxSubscriptions: number;
  private readonly storePath?: string;
  private isConfigured = false;

  constructor(options: PushServiceOptions = {}) {
    this.maxSubscriptions = Math.max(
      1,
      Math.min(LIMITS.MAX_PUSH_SUBSCRIPTIONS, options.maxSubscriptions ?? LIMITS.MAX_PUSH_SUBSCRIPTIONS)
    );
    this.storePath = options.storePath;

    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    const vapidEmail = process.env.VAPID_EMAIL;

    if (vapidPublicKey && vapidPrivateKey && vapidEmail) {
      webpush.setVapidDetails(`mailto:${vapidEmail}`, vapidPublicKey, vapidPrivateKey);
      this.isConfigured = true;
    }
  }

  async loadFromDisk(): Promise<void> {
    if (!this.storePath) return;
    const loaded = await readValidatedJsonFile(
      this.storePath,
      (raw): ValidatedPushSubscription[] | null => {
        if (!Array.isArray(raw)) return null;
        const valid: ValidatedPushSubscription[] = [];
        for (const item of raw) {
          const checked = validatePushSubscription(item);
          if (checked.ok) {
            valid.push(checked.value);
          }
          if (valid.length >= this.maxSubscriptions) break;
        }
        return valid;
      },
      LIMITS.MAX_FILE_READ_BYTES
    );

    if (!loaded) return;
    this.subscriptions.clear();
    for (const sub of loaded) {
      this.subscriptions.set(sub.endpoint, sub);
    }
  }

  async persistToDisk(): Promise<void> {
    if (!this.storePath) return;
    await atomicWriteJsonFile(this.storePath, Array.from(this.subscriptions.values()), 0o600);
  }

  /**
   * Validate and register a push subscription (bounded FIFO eviction).
   */
  addSubscription(subscription: unknown): boolean {
    const checked = validatePushSubscription(subscription);
    if (!checked.ok) {
      throw new Error(checked.error);
    }

    const endpoint = checked.value.endpoint;
    if (this.subscriptions.has(endpoint)) {
      this.subscriptions.delete(endpoint);
    }
    while (this.subscriptions.size >= this.maxSubscriptions) {
      const oldestKey = this.subscriptions.keys().next().value;
      if (oldestKey === undefined) break;
      this.subscriptions.delete(oldestKey);
    }

    this.subscriptions.set(endpoint, checked.value);
    if (this.storePath) {
      void this.persistToDisk().catch(() => {});
    }
    return true;
  }

  /**
   * Remove a subscription by endpoint
   */
  removeSubscription(endpoint: string): boolean {
    const checked = validatePushEndpoint(endpoint);
    if (!checked.ok) {
      return false;
    }
    const removed = this.subscriptions.delete(checked.value);
    if (removed && this.storePath) {
      void this.persistToDisk().catch(() => {});
    }
    return removed;
  }

  /**
   * Send notification to a specific validated subscription
   */
  async sendToSubscription(
    subscription: ValidatedPushSubscription,
    payload: {
      title: string;
      body: string;
      url?: string;
      sessionId?: string;
    }
  ): Promise<boolean> {
    if (!this.isConfigured) {
      return false;
    }

    try {
      await webpush.sendNotification(subscription, JSON.stringify(payload));
      return true;
    } catch (error: unknown) {
      const statusCode = getHttpStatusCode(error);
      console.error(
        `[PushService] Failed to send to ${maskEndpointForLog(subscription.endpoint)} (status=${statusCode ?? 'unknown'})`
      );

      if (statusCode === 410 || statusCode === 404) {
        this.removeSubscription(subscription.endpoint);
      }
      return false;
    }
  }

  /**
   * Send notification to all subscriptions (iterates snapshot to avoid concurrent mutation issues)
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
    const snapshot = Array.from(this.subscriptions.values());
    for (const subscription of snapshot) {
      const success = await this.sendToSubscription(subscription, payload);
      if (success) sent += 1;
    }
    return sent;
  }

  async notifyTaskComplete(sessionId: string, projectName: string): Promise<void> {
    await this.broadcast({
      title: 'Claude Code',
      body: `Task completed in ${projectName}`,
      url: `/session/${sessionId}`,
      sessionId,
    });
  }

  async notifyError(sessionId: string, errorMessage: string): Promise<void> {
    await this.broadcast({
      title: 'Claude Code Error',
      body: errorMessage,
      url: `/session/${sessionId}`,
      sessionId,
    });
  }

  get subscriptionCount(): number {
    return this.subscriptions.size;
  }
}
