import { lookup as dnsLookupAll } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import https from 'node:https';
import webpush, { type RequestOptions } from 'web-push';
import {
  LIMITS,
  isPrivateOrReservedIp,
  validatePushEndpoint,
  validatePushSubscription,
  type ValidatedPushSubscription,
} from '@claude-code-mobile/shared';
import { atomicWriteJsonFile, readValidatedJsonFile } from './primitives/atomic-store.js';

export type DnsLookupFn = (hostname: string) => Promise<readonly LookupAddress[]>;
export type SendNotificationFn = (
  subscription: ValidatedPushSubscription,
  payload: string,
  options: RequestOptions
) => Promise<unknown>;

export interface PushServiceOptions {
  storePath?: string;
  maxSubscriptions?: number;
  dnsLookup?: DnsLookupFn;
  sendNotification?: SendNotificationFn;
  vapidConfigured?: boolean;
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  return dnsLookupAll(hostname, { all: true, verbatim: true });
};

const defaultSendNotification: SendNotificationFn = (subscription, payload, options) => {
  return webpush.sendNotification(subscription, payload, options);
};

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
  private readonly dnsLookup: DnsLookupFn;
  private readonly sendNotificationFn: SendNotificationFn;
  private persistQueue: Promise<void> = Promise.resolve();
  private isConfigured = false;

  constructor(options: PushServiceOptions = {}) {
    this.maxSubscriptions = Math.max(
      1,
      Math.min(LIMITS.MAX_PUSH_SUBSCRIPTIONS, options.maxSubscriptions ?? LIMITS.MAX_PUSH_SUBSCRIPTIONS)
    );
    this.storePath = options.storePath;
    this.dnsLookup = options.dnsLookup ?? defaultDnsLookup;
    this.sendNotificationFn = options.sendNotification ?? defaultSendNotification;

    if (options.vapidConfigured !== undefined) {
      this.isConfigured = options.vapidConfigured;
      return;
    }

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

  /**
   * Serialize atomic disk writes through an async queue so concurrent mutations
   * never overwrite newer state with a stale snapshot.
   */
  persistToDisk(): Promise<void> {
    if (!this.storePath) return Promise.resolve();
    const targetPath = this.storePath;
    const next = this.persistQueue.then(
      () => atomicWriteJsonFile(targetPath, Array.from(this.subscriptions.values()), 0o600),
      () => atomicWriteJsonFile(targetPath, Array.from(this.subscriptions.values()), 0o600)
    );
    this.persistQueue = next.catch(() => {});
    return next;
  }

  /**
   * Resolve DNS for a validated push endpoint, verify EVERY resolved IP is globally
   * routable (blocking loopback/private/link-local/CGNAT/multicast/NAT64/rebinding),
   * and return an https.Agent pinned strictly to the validated IP(s).
   */
  async createPinnedHttpsAgent(endpoint: string): Promise<https.Agent> {
    const validated = validatePushEndpoint(endpoint);
    if (!validated.ok) {
      throw new Error(validated.error);
    }

    const parsed = new URL(validated.value);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    const resolved = await this.dnsLookup(hostname);
    if (!resolved || resolved.length === 0) {
      throw new Error('Push endpoint DNS resolution returned no addresses');
    }

    for (const record of resolved) {
      if (isPrivateOrReservedIp(record.address)) {
        throw new Error('Push endpoint resolved to a non-global IP address');
      }
    }

    const pinnedAddresses: LookupAddress[] = resolved.map((r) => ({
      address: r.address,
      family: r.family,
    }));
    const primary = pinnedAddresses[0];

    return new https.Agent({
      keepAlive: false,
      lookup: (_host, options, callback) => {
        if (options && typeof options === 'object' && options.all) {
          callback(null, pinnedAddresses);
        } else {
          callback(null, primary.address, primary.family);
        }
      },
    });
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
   * Send notification to a specific validated subscription using DNS-verified IP pinning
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

    let pinnedAgent: https.Agent | null = null;
    try {
      pinnedAgent = await this.createPinnedHttpsAgent(subscription.endpoint);
      await this.sendNotificationFn(subscription, JSON.stringify(payload), {
        agent: pinnedAgent,
        timeout: 10_000,
      });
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
    } finally {
      pinnedAgent?.destroy();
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
