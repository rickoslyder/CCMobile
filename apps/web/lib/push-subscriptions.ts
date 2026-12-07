import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  LIMITS,
  isPlainObject,
  validatePushEndpoint,
  validatePushSubscription,
  type ValidatedPushSubscription,
} from '@claude-code-mobile/shared';

export const subscriptions = new Map<string, ValidatedPushSubscription>();

const WEAK_PLACEHOLDER_SECRETS = new Set([
  '',
  'development-secret-change-in-production',
  'your-jwt-secret-here',
  'your-secure-api-key-here',
  'changeme',
  'secret',
]);

let loadedFromPath: string | null = null;
let knownDiskCount = 0;
let mutationQueue: Promise<void> = Promise.resolve();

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

function isWeakSecret(secret: string, nodeEnv: string): boolean {
  const trimmed = secret.trim();
  if (WEAK_PLACEHOLDER_SECRETS.has(trimmed)) {
    return true;
  }
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && trimmed.length < 16) {
    return true;
  }
  return false;
}

/**
 * Pure Node crypto HS256 JWT verification (strictly rejects non-HS256 algorithms,
 * alg:none, invalid signatures, and expired tokens).
 */
function verifyHs256Jwt(token: string, secret: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return false;

  try {
    const headerRaw: unknown = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    if (!isPlainObject(headerRaw) || headerRaw.alg !== 'HS256') {
      return false;
    }

    const expectedSig = createHmac('sha256', secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64url');
    if (!timingSafeCompare(sigB64, expectedSig)) {
      return false;
    }

    const payloadRaw: unknown = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!isPlainObject(payloadRaw)) {
      return false;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payloadRaw.exp === 'number' && payloadRaw.exp <= nowSec) {
      return false;
    }
    if (typeof payloadRaw.nbf === 'number' && payloadRaw.nbf > nowSec) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(fn, fn);
  mutationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function hydrateFromDiskLocked(): Promise<void> {
  const storePath = process.env['PUSH_SUBSCRIPTIONS_FILE']?.trim();
  if (!storePath) return;

  // Detect cold start, path change, or external subscriptions.clear() reset
  if (loadedFromPath === storePath && !(subscriptions.size === 0 && knownDiskCount > 0)) {
    return;
  }

  loadedFromPath = storePath;
  try {
    const info = await stat(storePath);
    if (!info.isFile() || info.size > LIMITS.MAX_FILE_READ_BYTES) {
      knownDiskCount = subscriptions.size;
      return;
    }
    const rawText = await readFile(storePath, 'utf8');
    const parsed: unknown = JSON.parse(rawText);
    if (!Array.isArray(parsed)) {
      knownDiskCount = subscriptions.size;
      return;
    }

    const hydrated = new Map<string, ValidatedPushSubscription>();
    for (const item of parsed) {
      const checked = validatePushSubscription(item);
      if (checked.ok) {
        hydrated.set(checked.value.endpoint, checked.value);
      }
      if (hydrated.size >= LIMITS.MAX_PUSH_SUBSCRIPTIONS) break;
    }

    // Preserve any in-memory additions while hydrating disk entries first
    const existingInMem = Array.from(subscriptions.values());
    subscriptions.clear();
    for (const sub of hydrated.values()) {
      subscriptions.set(sub.endpoint, sub);
    }
    for (const sub of existingInMem) {
      if (subscriptions.has(sub.endpoint)) {
        subscriptions.delete(sub.endpoint);
      }
      while (subscriptions.size >= LIMITS.MAX_PUSH_SUBSCRIPTIONS) {
        const oldestKey = subscriptions.keys().next().value;
        if (oldestKey === undefined) break;
        subscriptions.delete(oldestKey);
      }
      subscriptions.set(sub.endpoint, sub);
    }
    knownDiskCount = subscriptions.size;
  } catch {
    // Missing or unreadable file on initial boot is normal; start empty
    knownDiskCount = subscriptions.size;
  }
}

async function persistAtomicIfConfiguredLocked(): Promise<void> {
  const storePath = process.env['PUSH_SUBSCRIPTIONS_FILE']?.trim();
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
    knownDiskCount = subscriptions.size;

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

export function resetSubscriptionStoreForTest(): void {
  subscriptions.clear();
  loadedFromPath = null;
  knownDiskCount = 0;
}

export function verifyPushApiAuthorization(headers: Headers): { ok: true } | { ok: false; status: number; error: string } {
  const pushSecret = (process.env['PUSH_API_SECRET'] || '').trim();
  const apiKey = (process.env['API_KEY'] || '').trim();
  const jwtSecret = (process.env['JWT_SECRET'] || '').trim();
  const nodeEnv = (process.env['NODE_ENV'] || 'production').trim();

  const usablePushSecret = pushSecret && !isWeakSecret(pushSecret, nodeEnv) ? pushSecret : '';
  const usableApiKey = apiKey && !isWeakSecret(apiKey, nodeEnv) ? apiKey : '';
  const usableJwtSecret = jwtSecret && !isWeakSecret(jwtSecret, nodeEnv) ? jwtSecret : '';

  const hasAnySecret = Boolean(usablePushSecret || usableApiKey || usableJwtSecret);

  if (!hasAnySecret) {
    const explicitDevOptIn =
      process.env['ALLOW_INSECURE_DEV_NO_AUTH'] === 'true' ||
      process.env['ALLOW_INSECURE_DEV_AUTH'] === 'true';
    if (nodeEnv === 'development' && explicitDevOptIn) {
      return { ok: true };
    }
    return { ok: false, status: 503, error: 'Push API authentication is not configured' };
  }

  const authHeader = (headers.get('authorization') || '').trim();
  const apiKeyHeader = (headers.get('x-api-key') || '').trim();
  const isBearer = authHeader.startsWith('Bearer ');
  const candidate = isBearer ? authHeader.slice(7).trim() : apiKeyHeader || authHeader;

  if (!candidate || candidate.length > 4096) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }

  if (usablePushSecret && timingSafeCompare(candidate, usablePushSecret)) {
    return { ok: true };
  }
  if (usableApiKey && timingSafeCompare(candidate, usableApiKey)) {
    return { ok: true };
  }
  if (usableJwtSecret && isBearer && verifyHs256Jwt(candidate, usableJwtSecret)) {
    return { ok: true };
  }

  return { ok: false, status: 401, error: 'Unauthorized' };
}

export async function addSubscription(raw: unknown): Promise<{ ok: true; subscription: ValidatedPushSubscription } | { ok: false; error: string }> {
  const validated = validatePushSubscription(raw);
  if (!validated.ok) {
    return validated;
  }

  return enqueueMutation(async () => {
    await hydrateFromDiskLocked();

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
    await persistAtomicIfConfiguredLocked();
    return { ok: true, subscription: validated.value };
  });
}

export async function removeSubscription(rawEndpoint: unknown): Promise<{ ok: true; removed: boolean } | { ok: false; error: string }> {
  const validated = validatePushEndpoint(rawEndpoint);
  if (!validated.ok) {
    return validated;
  }

  return enqueueMutation(async () => {
    await hydrateFromDiskLocked();

    const removed = subscriptions.delete(validated.value);
    if (removed) {
      await persistAtomicIfConfiguredLocked();
    }
    return { ok: true, removed };
  });
}

export async function loadSubscriptions(): Promise<ValidatedPushSubscription[]> {
  return enqueueMutation(async () => {
    await hydrateFromDiskLocked();
    return Array.from(subscriptions.values());
  });
}

export function getSubscriptions(): ValidatedPushSubscription[] {
  return Array.from(subscriptions.values());
}
