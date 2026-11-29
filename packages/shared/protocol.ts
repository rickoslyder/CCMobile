import { LIMITS } from './limits.js';
import type {
  ClientMessage,
  FileEntry,
  GitStatus,
  ParsedMessage,
  Project,
  ServerMessage,
  Session,
  SessionStatus,
  ToolUse,
  ValidatedPushSubscription,
} from './types.js';

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROJECT_ID_RE = /^(?!\.\.?$)[A-Za-z0-9._+=-]{1,256}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE64URL_KEY_RE = /^[A-Za-z0-9+/_-]{16,256}={0,2}$/;

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

function isBoundedString(
  value: unknown,
  minLen: number,
  maxLen: number
): value is string {
  return typeof value === 'string' && value.length >= minLen && value.length <= maxLen;
}

function isSafePathString(value: unknown): value is string {
  return (
    isBoundedString(value, 1, LIMITS.MAX_PATH_CHARS) &&
    !value.includes('\0')
  );
}

export function validateSessionId(value: unknown): string | null {
  if (!isBoundedString(value, 1, LIMITS.MAX_ID_CHARS)) {
    return null;
  }
  if (value.includes('..') || !SESSION_ID_RE.test(value)) {
    return null;
  }
  return value;
}

export function validateProjectId(value: unknown): string | null {
  if (!isBoundedString(value, 1, LIMITS.MAX_PROJECT_ID_CHARS)) {
    return null;
  }
  if (value.includes('..') || !PROJECT_ID_RE.test(value)) {
    return null;
  }
  return value;
}

export function validateIdempotencyKey(value: unknown): string | null {
  if (!isBoundedString(value, 1, LIMITS.MAX_ID_CHARS)) {
    return null;
  }
  if (!IDEMPOTENCY_KEY_RE.test(value)) {
    return null;
  }
  return value;
}

export function validateRelativeGitFile(value: unknown): string | null {
  if (!isBoundedString(value, 1, 1024)) {
    return null;
  }
  if (value.includes('\0') || value.startsWith('/') || value.startsWith('\\')) {
    return null;
  }
  if (/^[A-Za-z]:/.test(value)) {
    return null;
  }
  const segments = value.split(/[\\/]/);
  for (const seg of segments) {
    if (seg === '..' || seg === '') {
      return null;
    }
  }
  return value;
}

// ============================================================================
// Client → Server Wire Parser
// ============================================================================

export function parseClientMessage(raw: unknown): ValidationResult<ClientMessage> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Message must be a JSON object' };
  }

  const type = raw.type;
  if (typeof type !== 'string') {
    return { ok: false, error: 'Missing or invalid message type' };
  }

  switch (type) {
    case 'input': {
      const sessionId = validateSessionId(raw.sessionId);
      if (!sessionId) {
        return { ok: false, error: 'Invalid sessionId' };
      }
      if (!isBoundedString(raw.content, 1, LIMITS.MAX_PROMPT_CHARS)) {
        return { ok: false, error: 'Invalid or oversized content' };
      }
      if (raw.idempotencyKey !== undefined) {
        const key = validateIdempotencyKey(raw.idempotencyKey);
        if (!key) {
          return { ok: false, error: 'Invalid idempotencyKey' };
        }
        return { ok: true, value: { type: 'input', sessionId, content: raw.content, idempotencyKey: key } };
      }
      return { ok: true, value: { type: 'input', sessionId, content: raw.content } };
    }

    case 'start': {
      if (!isSafePathString(raw.projectPath)) {
        return { ok: false, error: 'Invalid projectPath' };
      }
      let resume: string | undefined;
      if (raw.resume !== undefined) {
        const validResume = validateSessionId(raw.resume);
        if (!validResume) {
          return { ok: false, error: 'Invalid resume sessionId' };
        }
        resume = validResume;
      }
      let idempotencyKey: string | undefined;
      if (raw.idempotencyKey !== undefined) {
        const key = validateIdempotencyKey(raw.idempotencyKey);
        if (!key) {
          return { ok: false, error: 'Invalid idempotencyKey' };
        }
        idempotencyKey = key;
      }
      return {
        ok: true,
        value: {
          type: 'start',
          projectPath: raw.projectPath,
          ...(resume !== undefined ? { resume } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        },
      };
    }

    case 'stop': {
      const sessionId = validateSessionId(raw.sessionId);
      if (!sessionId) return { ok: false, error: 'Invalid sessionId' };
      return { ok: true, value: { type: 'stop', sessionId } };
    }

    case 'subscribe': {
      const sessionId = validateSessionId(raw.sessionId);
      if (!sessionId) return { ok: false, error: 'Invalid sessionId' };
      return { ok: true, value: { type: 'subscribe', sessionId } };
    }

    case 'unsubscribe': {
      const sessionId = validateSessionId(raw.sessionId);
      if (!sessionId) return { ok: false, error: 'Invalid sessionId' };
      return { ok: true, value: { type: 'unsubscribe', sessionId } };
    }

    case 'list-sessions':
      return { ok: true, value: { type: 'list-sessions' } };

    case 'list-projects':
      return { ok: true, value: { type: 'list-projects' } };

    case 'get-session-messages': {
      const sessionId = validateSessionId(raw.sessionId);
      if (!sessionId) return { ok: false, error: 'Invalid sessionId' };
      return { ok: true, value: { type: 'get-session-messages', sessionId } };
    }

    case 'read-file': {
      if (!isSafePathString(raw.path)) return { ok: false, error: 'Invalid file path' };
      return { ok: true, value: { type: 'read-file', path: raw.path } };
    }

    case 'write-file': {
      if (!isSafePathString(raw.path)) return { ok: false, error: 'Invalid file path' };
      if (!isBoundedString(raw.content, 0, LIMITS.MAX_FILE_WRITE_BYTES)) {
        return { ok: false, error: 'Invalid or oversized file content' };
      }
      return { ok: true, value: { type: 'write-file', path: raw.path, content: raw.content } };
    }

    case 'list-files': {
      if (!isSafePathString(raw.path)) return { ok: false, error: 'Invalid directory path' };
      return { ok: true, value: { type: 'list-files', path: raw.path } };
    }

    case 'git-status': {
      if (!isSafePathString(raw.projectPath)) return { ok: false, error: 'Invalid projectPath' };
      return { ok: true, value: { type: 'git-status', projectPath: raw.projectPath } };
    }

    case 'git-diff': {
      if (!isSafePathString(raw.projectPath)) return { ok: false, error: 'Invalid projectPath' };
      if (raw.file !== undefined) {
        const file = validateRelativeGitFile(raw.file);
        if (!file) return { ok: false, error: 'Invalid relative git file path' };
        return { ok: true, value: { type: 'git-diff', projectPath: raw.projectPath, file } };
      }
      return { ok: true, value: { type: 'git-diff', projectPath: raw.projectPath } };
    }

    case 'ping':
      return { ok: true, value: { type: 'ping' } };

    default:
      return { ok: false, error: 'Unknown message type' };
  }
}

// ============================================================================
// Server → Client Wire Parser
// ============================================================================

function isSessionStatus(value: unknown): value is SessionStatus {
  return value === 'running' || value === 'idle' || value === 'error' || value === 'stopped';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseSession(raw: unknown): Session | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.projectId !== 'string' ||
    typeof raw.projectPath !== 'string' ||
    typeof raw.projectName !== 'string' ||
    typeof raw.lastMessage !== 'string' ||
    typeof raw.lastMessageTimestamp !== 'string' ||
    typeof raw.messageCount !== 'number' ||
    !isSessionStatus(raw.status) ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.updatedAt !== 'string'
  ) {
    return null;
  }
  return {
    id: raw.id,
    projectId: raw.projectId,
    projectPath: raw.projectPath,
    projectName: raw.projectName,
    lastMessage: raw.lastMessage,
    lastMessageTimestamp: raw.lastMessageTimestamp,
    messageCount: raw.messageCount,
    status: raw.status,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function parseProject(raw: unknown): Project | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.path !== 'string' ||
    typeof raw.name !== 'string' ||
    typeof raw.sessionCount !== 'number' ||
    typeof raw.lastActivity !== 'string'
  ) {
    return null;
  }
  return {
    id: raw.id,
    path: raw.path,
    name: raw.name,
    sessionCount: raw.sessionCount,
    lastActivity: raw.lastActivity,
  };
}

function parseToolUse(raw: unknown): ToolUse | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.name !== 'string' ||
    !isPlainObject(raw.input)
  ) {
    return null;
  }
  if (raw.result !== undefined && typeof raw.result !== 'string') return null;
  if (raw.isError !== undefined && typeof raw.isError !== 'boolean') return null;
  return {
    id: raw.id,
    name: raw.name,
    input: raw.input,
    ...(raw.result !== undefined ? { result: raw.result } : {}),
    ...(raw.isError !== undefined ? { isError: raw.isError } : {}),
  };
}

function parseParsedMessage(raw: unknown): ParsedMessage | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.id !== 'string' ||
    (raw.role !== 'user' && raw.role !== 'assistant' && raw.role !== 'system') ||
    typeof raw.content !== 'string'
  ) {
    return null;
  }
  let timestamp: Date;
  if (raw.timestamp instanceof Date) {
    timestamp = raw.timestamp;
  } else if (typeof raw.timestamp === 'string' || typeof raw.timestamp === 'number') {
    timestamp = new Date(raw.timestamp);
  } else {
    return null;
  }
  if (Number.isNaN(timestamp.getTime())) {
    timestamp = new Date(0);
  }
  let toolUses: ToolUse[] | undefined;
  if (raw.toolUses !== undefined) {
    if (!Array.isArray(raw.toolUses)) return null;
    toolUses = [];
    for (const item of raw.toolUses) {
      const parsed = parseToolUse(item);
      if (!parsed) return null;
      toolUses.push(parsed);
    }
  }
  return {
    id: raw.id,
    role: raw.role,
    content: raw.content,
    timestamp,
    ...(toolUses !== undefined ? { toolUses } : {}),
  };
}

function parseFileEntry(raw: unknown): FileEntry | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.name !== 'string' ||
    typeof raw.path !== 'string' ||
    (raw.type !== 'file' && raw.type !== 'directory')
  ) {
    return null;
  }
  if (raw.size !== undefined && typeof raw.size !== 'number') return null;
  if (raw.modifiedAt !== undefined && typeof raw.modifiedAt !== 'string') return null;
  return {
    name: raw.name,
    path: raw.path,
    type: raw.type,
    ...(raw.size !== undefined ? { size: raw.size } : {}),
    ...(raw.modifiedAt !== undefined ? { modifiedAt: raw.modifiedAt } : {}),
  };
}

function parseGitStatus(raw: unknown): GitStatus | null {
  if (!isPlainObject(raw)) return null;
  if (
    (raw.current !== null && typeof raw.current !== 'string') ||
    (raw.tracking !== null && typeof raw.tracking !== 'string') ||
    typeof raw.ahead !== 'number' ||
    typeof raw.behind !== 'number' ||
    !isStringArray(raw.staged) ||
    !isStringArray(raw.modified) ||
    !isStringArray(raw.deleted) ||
    !isStringArray(raw.untracked) ||
    !isStringArray(raw.conflicted)
  ) {
    return null;
  }
  return {
    current: raw.current,
    tracking: raw.tracking,
    ahead: raw.ahead,
    behind: raw.behind,
    staged: raw.staged,
    modified: raw.modified,
    deleted: raw.deleted,
    untracked: raw.untracked,
    conflicted: raw.conflicted,
  };
}

export function parseServerMessage(raw: unknown): ValidationResult<ServerMessage> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Server message must be a JSON object' };
  }

  const type = raw.type;
  if (typeof type !== 'string') {
    return { ok: false, error: 'Missing server message type' };
  }

  switch (type) {
    case 'connected':
      if (typeof raw.version !== 'string') return { ok: false, error: 'Invalid connected payload' };
      return { ok: true, value: { type: 'connected', version: raw.version } };

    case 'pong':
      return { ok: true, value: { type: 'pong' } };

    case 'ack':
      if (
        typeof raw.idempotencyKey !== 'string' ||
        typeof raw.sessionId !== 'string' ||
        typeof raw.duplicate !== 'boolean'
      ) {
        return { ok: false, error: 'Invalid ack payload' };
      }
      return {
        ok: true,
        value: {
          type: 'ack',
          idempotencyKey: raw.idempotencyKey,
          sessionId: raw.sessionId,
          duplicate: raw.duplicate,
        },
      };

    case 'output':
      if (
        typeof raw.sessionId !== 'string' ||
        typeof raw.content !== 'string' ||
        typeof raw.stream !== 'boolean'
      ) {
        return { ok: false, error: 'Invalid output payload' };
      }
      return {
        ok: true,
        value: { type: 'output', sessionId: raw.sessionId, content: raw.content, stream: raw.stream },
      };

    case 'status':
      if (typeof raw.sessionId !== 'string' || !isSessionStatus(raw.status)) {
        return { ok: false, error: 'Invalid status payload' };
      }
      return { ok: true, value: { type: 'status', sessionId: raw.sessionId, status: raw.status } };

    case 'session-created':
      if (typeof raw.sessionId !== 'string' || typeof raw.projectPath !== 'string') {
        return { ok: false, error: 'Invalid session-created payload' };
      }
      return {
        ok: true,
        value: { type: 'session-created', sessionId: raw.sessionId, projectPath: raw.projectPath },
      };

    case 'session-ended':
      if (typeof raw.sessionId !== 'string') return { ok: false, error: 'Invalid session-ended payload' };
      return { ok: true, value: { type: 'session-ended', sessionId: raw.sessionId } };

    case 'sessions-list': {
      if (!Array.isArray(raw.sessions)) return { ok: false, error: 'Invalid sessions-list payload' };
      const sessions: Session[] = [];
      for (const item of raw.sessions) {
        const s = parseSession(item);
        if (!s) return { ok: false, error: 'Invalid session item in sessions-list' };
        sessions.push(s);
      }
      return { ok: true, value: { type: 'sessions-list', sessions } };
    }

    case 'projects-list': {
      if (!Array.isArray(raw.projects)) return { ok: false, error: 'Invalid projects-list payload' };
      const projects: Project[] = [];
      for (const item of raw.projects) {
        const p = parseProject(item);
        if (!p) return { ok: false, error: 'Invalid project item in projects-list' };
        projects.push(p);
      }
      return { ok: true, value: { type: 'projects-list', projects } };
    }

    case 'session-messages': {
      if (typeof raw.sessionId !== 'string' || !Array.isArray(raw.messages)) {
        return { ok: false, error: 'Invalid session-messages payload' };
      }
      const messages: ParsedMessage[] = [];
      for (const item of raw.messages) {
        const m = parseParsedMessage(item);
        if (!m) return { ok: false, error: 'Invalid message in session-messages' };
        messages.push(m);
      }
      return { ok: true, value: { type: 'session-messages', sessionId: raw.sessionId, messages } };
    }

    case 'file-content':
      if (typeof raw.path !== 'string' || typeof raw.content !== 'string') {
        return { ok: false, error: 'Invalid file-content payload' };
      }
      return { ok: true, value: { type: 'file-content', path: raw.path, content: raw.content } };

    case 'file-saved':
      if (typeof raw.path !== 'string') return { ok: false, error: 'Invalid file-saved payload' };
      return { ok: true, value: { type: 'file-saved', path: raw.path } };

    case 'file-list': {
      if (typeof raw.path !== 'string' || !Array.isArray(raw.files)) {
        return { ok: false, error: 'Invalid file-list payload' };
      }
      const files: FileEntry[] = [];
      for (const item of raw.files) {
        const entry = parseFileEntry(item);
        if (!entry) return { ok: false, error: 'Invalid file entry in file-list' };
        files.push(entry);
      }
      return { ok: true, value: { type: 'file-list', path: raw.path, files } };
    }

    case 'git-status-result': {
      if (typeof raw.projectPath !== 'string') {
        return { ok: false, error: 'Invalid git-status-result projectPath' };
      }
      const status = parseGitStatus(raw.status);
      if (!status) return { ok: false, error: 'Invalid git-status-result payload' };
      return { ok: true, value: { type: 'git-status-result', projectPath: raw.projectPath, status } };
    }

    case 'git-diff-result':
      if (typeof raw.projectPath !== 'string' || typeof raw.diff !== 'string') {
        return { ok: false, error: 'Invalid git-diff-result payload' };
      }
      if (raw.file !== undefined && typeof raw.file !== 'string') {
        return { ok: false, error: 'Invalid git-diff-result file' };
      }
      return {
        ok: true,
        value: {
          type: 'git-diff-result',
          projectPath: raw.projectPath,
          ...(raw.file !== undefined ? { file: raw.file } : {}),
          diff: raw.diff,
        },
      };

    case 'error':
      if (typeof raw.message !== 'string') return { ok: false, error: 'Invalid error payload' };
      if (raw.code !== undefined && typeof raw.code !== 'string') {
        return { ok: false, error: 'Invalid error code' };
      }
      return {
        ok: true,
        value: {
          type: 'error',
          message: raw.message,
          ...(raw.code !== undefined ? { code: raw.code } : {}),
        },
      };

    default:
      return { ok: false, error: 'Unknown server message type' };
  }
}

// ============================================================================
// URL, Push Subscription & Markdown Safety Validators
// ============================================================================

export function validateWsUrl(raw: string): ValidationResult<URL> {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\0]/.test(trimmed)) {
    return { ok: false, error: 'Invalid WebSocket URL' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Malformed WebSocket URL' };
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return { ok: false, error: 'WebSocket URL must use ws:// or wss://' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'WebSocket URL must not contain embedded credentials' };
  }
  return { ok: true, value: parsed };
}

export function maskSensitiveUrl(input: URL | string): string {
  try {
    const parsed = typeof input === 'string' ? new URL(input) : new URL(input.toString());
    const sensitiveParams = ['token', 'api_key', 'apikey', 'key', 'secret', 'auth', 'authorization'];
    for (const param of sensitiveParams) {
      if (parsed.searchParams.has(param)) {
        parsed.searchParams.set(param, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    return '[invalid-url]';
  }
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::' ||
    lower === '::1' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }

  // IPv4 literal checks
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }

  // IPv6 private/link-local/mapped-IPv4 (must contain ':')
  if (
    lower.includes(':') &&
    (lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('::ffff:'))
  ) {
    return true;
  }

  return false;
}

export function validatePushEndpoint(endpoint: unknown): ValidationResult<string> {
  if (!isBoundedString(endpoint, 12, LIMITS.MAX_PUSH_ENDPOINT_CHARS) || endpoint.includes('\0')) {
    return { ok: false, error: 'Invalid push endpoint' };
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { ok: false, error: 'Malformed push endpoint URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Push endpoint must use HTTPS' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Push endpoint must not include credentials' };
  }
  if (!parsed.hostname || isPrivateOrLocalHostname(parsed.hostname)) {
    return { ok: false, error: 'Push endpoint host is not permitted' };
  }
  return { ok: true, value: parsed.toString() };
}

export function validatePushSubscription(raw: unknown): ValidationResult<ValidatedPushSubscription> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Push subscription must be a JSON object' };
  }
  const endpointResult = validatePushEndpoint(raw.endpoint);
  if (!endpointResult.ok) {
    return endpointResult;
  }
  if (!isPlainObject(raw.keys)) {
    return { ok: false, error: 'Invalid subscription: missing keys' };
  }
  const p256dh = raw.keys.p256dh;
  const auth = raw.keys.auth;
  if (typeof p256dh !== 'string' || !BASE64URL_KEY_RE.test(p256dh)) {
    return { ok: false, error: 'Invalid subscription: malformed p256dh key' };
  }
  if (typeof auth !== 'string' || !BASE64URL_KEY_RE.test(auth)) {
    return { ok: false, error: 'Invalid subscription: malformed auth key' };
  }
  let expirationTime: number | null | undefined;
  if (raw.expirationTime !== undefined && raw.expirationTime !== null) {
    if (typeof raw.expirationTime !== 'number' || !Number.isFinite(raw.expirationTime)) {
      return { ok: false, error: 'Invalid subscription: malformed expirationTime' };
    }
    expirationTime = raw.expirationTime;
  } else {
    expirationTime = raw.expirationTime;
  }

  return {
    ok: true,
    value: {
      endpoint: endpointResult.value,
      ...(expirationTime !== undefined ? { expirationTime } : {}),
      keys: { p256dh, auth },
    },
  };
}

export function sanitizeMarkdownHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return undefined;
  }
  if (trimmed.startsWith('#') || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      return trimmed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
