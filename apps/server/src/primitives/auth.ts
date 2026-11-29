import { timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';

const WEAK_PLACEHOLDER_SECRETS = new Set([
  '',
  'development-secret-change-in-production',
  'your-jwt-secret-here',
  'your-secure-api-key-here',
  'changeme',
  'secret',
]);

export interface AuthConfig {
  readonly nodeEnv: string;
  readonly apiKey: string;
  readonly jwtSecret: string;
  readonly allowedOrigins: readonly string[];
  readonly allowInsecureDevNoAuth: boolean;
}

export type AuthResult =
  | { readonly ok: true; readonly mode: 'api-key' | 'jwt' | 'dev-open'; readonly subject?: string }
  | { readonly ok: false; readonly code: 'AUTH_REQUIRED' | 'INVALID_TOKEN' | 'AUTH_MISCONFIGURED'; readonly message: string };

/**
 * Constant-time UTF-8 string equality safe against mismatched lengths and empty inputs.
 * Never throws RangeError.
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Perform a dummy constant-time compare on equal-length buffers to keep branch work uniform
    if (bufA.length > 0) {
      timingSafeEqual(bufA, bufA);
    }
    return false;
  }
  if (bufA.length === 0) {
    return true;
  }
  return timingSafeEqual(bufA, bufB);
}

export function isWeakSecret(secret: string, nodeEnv: string): boolean {
  const trimmed = secret.trim();
  if (WEAK_PLACEHOLDER_SECRETS.has(trimmed)) {
    return true;
  }
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && trimmed.length < 16) {
    return true;
  }
  return false;
}

export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) return [];
  const origins: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error('Invalid ALLOWED_ORIGINS configuration: empty origin entry');
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid ALLOWED_ORIGINS entry: "${trimmed}"`);
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      parsed.origin === 'null'
    ) {
      throw new Error(`Invalid ALLOWED_ORIGINS entry: "${trimmed}"`);
    }
    origins.push(parsed.origin);
  }
  if (origins.length === 0) {
    throw new Error('Invalid ALLOWED_ORIGINS configuration: no valid origins provided');
  }
  return Array.from(new Set(origins));
}

export function buildAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const nodeEnv = (env.NODE_ENV || 'production').trim();
  const apiKey = (env.API_KEY || '').trim();
  const jwtSecret = (env.JWT_SECRET || '').trim();
  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);

  // Strict opt-in dev-only no-auth mode: ONLY when NODE_ENV=development,
  // neither API_KEY nor JWT_SECRET is set, AND explicit opt-in flag === 'true'.
  // Unset NODE_ENV, staging, production, and default development ALL fail closed.
  const explicitDevNoAuthOptIn =
    env.ALLOW_INSECURE_DEV_NO_AUTH === 'true' || env.ALLOW_INSECURE_DEV_AUTH === 'true';
  const allowInsecureDevNoAuth =
    nodeEnv === 'development' &&
    apiKey.length === 0 &&
    jwtSecret.length === 0 &&
    explicitDevNoAuthOptIn;

  return {
    nodeEnv,
    apiKey,
    jwtSecret,
    allowedOrigins,
    allowInsecureDevNoAuth,
  };
}

export function isOriginAllowed(
  originHeader: string | undefined,
  allowedOrigins: readonly string[]
): boolean {
  if (allowedOrigins.length === 0) {
    return true;
  }
  if (!originHeader) {
    return false;
  }
  try {
    const normalized = new URL(originHeader).origin;
    return allowedOrigins.includes(normalized);
  } catch {
    return false;
  }
}

export function verifyAuthToken(rawToken: string, config: AuthConfig): AuthResult {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';

  if (token.length === 0) {
    if (config.allowInsecureDevNoAuth) {
      return { ok: true, mode: 'dev-open' };
    }
    return {
      ok: false,
      code: 'AUTH_REQUIRED',
      message: 'Authentication required',
    };
  }

  // Reject excessively large token strings immediately
  if (token.length > 4096) {
    return {
      ok: false,
      code: 'INVALID_TOKEN',
      message: 'Authentication failed',
    };
  }

  // 1. Check API key (supports raw API key or "Bearer <apiKey>" only if exact match)
  const hasUsableApiKey =
    config.apiKey.length > 0 && !isWeakSecret(config.apiKey, config.nodeEnv);
  if (hasUsableApiKey && timingSafeEqualStrings(token, config.apiKey)) {
    return { ok: true, mode: 'api-key' };
  }

  // 2. Check JWT Bearer token with strictly pinned HS256 algorithm allowlist
  if (token.startsWith('Bearer ')) {
    const jwtCandidate = token.slice(7).trim();
    if (!jwtCandidate) {
      return { ok: false, code: 'INVALID_TOKEN', message: 'Authentication failed' };
    }

    if (hasUsableApiKey && timingSafeEqualStrings(jwtCandidate, config.apiKey)) {
      return { ok: true, mode: 'api-key' };
    }

    if (isWeakSecret(config.jwtSecret, config.nodeEnv)) {
      return {
        ok: false,
        code: 'AUTH_MISCONFIGURED',
        message: 'JWT authentication is not configured with a strong secret',
      };
    }

    try {
      const verified = jwt.verify(jwtCandidate, config.jwtSecret, {
        algorithms: ['HS256'],
      });
      const subject =
        typeof verified === 'object' &&
        verified !== null &&
        'sub' in verified &&
        typeof verified.sub === 'string'
          ? verified.sub
          : undefined;
      return { ok: true, mode: 'jwt', subject };
    } catch {
      return {
        ok: false,
        code: 'INVALID_TOKEN',
        message: 'Authentication failed',
      };
    }
  }

  return {
    ok: false,
    code: 'AUTH_REQUIRED',
    message: 'Authentication required',
  };
}
