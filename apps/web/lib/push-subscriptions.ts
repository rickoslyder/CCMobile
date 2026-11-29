import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  LIMITS,
  validatePushEndpoint,
  validatePushSubscription,
  type ValidatedPushSubscription,
} from '@claude-code-mobile/shared';

export const subscriptions = new Map<string, ValidatedPushSubscription>();

function timingSafeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    if (bufA.length > 0) {
      timingSafeEqual(bufA, bufA);
    }
    return false;
  }
  if (bufA.length === 0) return true;
  return timingSafeEqual(bufA, bufB);
}

async function persistAtomicIfConfigured(): Promise<void> {
  const storePath = process.env.PUSH_SUBSCRIPTIONS_FILE?.trim();
  if (!storePath) return;

  const parentDir = dirname(storePath);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const tmpPath = `${storePath}.${process.pid}.${randomUUID()}.tmp`;
  const payload = JSON.stringify(Array.from(subscriptions.values()), null, 2) + '\n';

  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(tmpPath, 'wx', 0o600);
    await fh.writeFile(payload, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    await rename(tmpPath, storePath);

    let dirHandle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      dirHandle = await open(parentDir, 'r');
      await dirHandle.sync();
    } catch {
      // Best-effort directory fsync
    } finally {
      await dirHandle?.close().catch(() => {});
    }
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export function verifyPushApiAuthorization(headers: Headers): { ok: true } | { ok: false; status: number; error: string } {
  const configuredSecret = (process.env.PUSH_API_SECRET || process.env.API_KEY || '').trim();
  const nodeEnv = (process.env.NODE_ENV || 'development').trim();

  if (!configuredSecret) {
    if (nodeEnv === 'production') {
      return { ok: false, status: 503, error: 'Push API authentication is not configured' };
    }
    return { ok: true };
  }

  const authHeader = (headers.get('authorization') || '').trim();
  const apiKeyHeader = (headers.get('x-api-key') || '').trim();
  const candidate = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : apiKeyHeader || authHeader;

  if (!candidate || !timingSafeCompare(candidate, configuredSecret)) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  return { ok: true };
}

export async function addSubscription(raw: unknown): Promise<{ ok: true; subscription: ValidatedPushSubscription } | { ok: false; error: string }> {
  const validated = validatePushSubscription(raw);
  if (!validated.ok) {
    return validated;
  }

  const endpoint = validated.value.endpoint;
  if (subscriptions.has(endpoint)) {
    subscriptions.delete(endpoint);
  }
  while (subscriptions.size >= LIMITS.MAX_PUSH_SUBSCRIPTIONS) {
    const oldestKey = subscriptions.keys().next().value;
    if (oldestKey === undefined) break;
    subscriptions.delete(oldestKey);
  }

  subscriptions.set(endpoint, validated.value);
  await persistAtomicIfConfigured();
  return { ok: true, subscription: validated.value };
}

export async function removeSubscription(rawEndpoint: unknown): Promise<{ ok: true; removed: boolean } | { ok: false; error: string }> {
  const validated = validatePushEndpoint(rawEndpoint);
  if (!validated.ok) {
    return validated;
  }

  const removed = subscriptions.delete(validated.value);
  if (removed) {
    await persistAtomicIfConfigured();
  }
  return { ok: true, removed };
}

export function getSubscriptions(): ValidatedPushSubscription[] {
  return Array.from(subscriptions.values());
}
