import { createServer, type Server as HttpServer } from 'node:http';
import { lstat, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import simpleGit, { type SimpleGit } from 'simple-git';
import {
  LIMITS,
  isMessageAuthorized,
  isSessionTerminal,
  messageMutatesState,
  messageRequiresPathJail,
  parseClientMessage,
  transitionSession,
  validateRelativeGitFile,
  type ClientMessage,
  type FileEntry,
  type GitStatus,
  type ServerMessage,
  type SessionLifecycleState,
} from '@claude-code-mobile/shared';
import { SessionManager } from './session-manager.js';
import { ProcessManager } from './process-manager.js';
import {
  buildAuthConfig,
  isOriginAllowed,
  verifyAuthToken,
  type AuthConfig,
} from './primitives/auth.js';
import { createPathJail, PathAccessError, type PathJail } from './primitives/path-jail.js';
import {
  IdempotencyStore,
  type IdempotencyReservation,
} from './primitives/idempotency.js';
import { buildSanitizedGitEnv } from './primitives/subprocess.js';

export interface AppServerOptions {
  port?: number;
  host?: string;
  authConfig?: AuthConfig;
  allowedPaths?: readonly string[];
  claudeDir?: string;
  claudePath?: string;
  maxConcurrentSessions?: number;
  heartbeatIntervalMs?: number;
  watchSessions?: boolean;
  stopGraceMs?: number;
  sigkillGraceMs?: number;
  cleanupSigkillMs?: number;
}

export interface AppServerHandle {
  readonly server: HttpServer;
  readonly wss: WebSocketServer;
  readonly pathJail: PathJail;
  readonly sessionManager: SessionManager;
  readonly processManager: ProcessManager;
  readonly authConfig: AuthConfig;
  start(): Promise<{ port: number }>;
  close(): Promise<void>;
}

interface ClientState {
  authenticated: boolean;
  alive: boolean;
  subscribedSessions: Set<string>;
  rateWindowStart: number;
  rateWindowCount: number;
}

function send(ws: WebSocket, message: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function checkRateLimit(state: ClientState, now: number): boolean {
  if (now - state.rateWindowStart >= LIMITS.WS_RATE_WINDOW_MS) {
    state.rateWindowStart = now;
    state.rateWindowCount = 1;
    return true;
  }
  state.rateWindowCount += 1;
  return state.rateWindowCount <= LIMITS.MAX_WS_MESSAGES_PER_WINDOW;
}

export function resolveDefaultAllowedPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const rawAllowedPaths = env.ALLOWED_PATHS;
  if (rawAllowedPaths !== undefined && rawAllowedPaths.trim().length > 0) {
    const parsed: string[] = [];
    for (const part of rawAllowedPaths.split(',')) {
      const trimmed = part.trim();
      if (!trimmed || !isAbsolute(trimmed) || trimmed.includes('\0')) {
        throw new Error(`Invalid ALLOWED_PATHS entry: "${trimmed}"`);
      }
      parsed.push(trimmed);
    }
    if (parsed.length === 0) {
      throw new Error('Invalid ALLOWED_PATHS configuration: no valid absolute paths provided');
    }
    return Array.from(new Set(parsed));
  }

  const projectsDir = env.PROJECTS_DIR?.trim();
  if (projectsDir) {
    if (!isAbsolute(projectsDir) || projectsDir.includes('\0')) {
      throw new Error(`Invalid PROJECTS_DIR path: "${projectsDir}"`);
    }
    return [projectsDir];
  }

  return [homedir(), '/tmp', '/root'];
}

export function createAppServer(options: AppServerOptions = {}): AppServerHandle {
  const port = options.port ?? parseInt(process.env.PORT || '8080', 10);
  const host = options.host;
  const authConfig = options.authConfig ?? buildAuthConfig(process.env);

  const defaultAllowedPaths = resolveDefaultAllowedPaths(process.env);
  const pathJail = createPathJail(options.allowedPaths ?? defaultAllowedPaths);

  const sessionManager = new SessionManager(options.claudeDir);
  const processManager = new ProcessManager({
    claudePath: options.claudePath ?? process.env.CLAUDE_PATH ?? 'claude',
    maxConcurrentSessions:
      options.maxConcurrentSessions ?? parseInt(process.env.MAX_SESSIONS || '5', 10),
    pathJail,
    stopGraceMs: options.stopGraceMs,
    sigkillGraceMs: options.sigkillGraceMs,
    cleanupSigkillMs: options.cleanupSigkillMs,
  });

  const idempotencyStore = new IdempotencyStore();
  const clientStates = new WeakMap<WebSocket, ClientState>();
  const sessionLifecycle = new Map<string, SessionLifecycleState>();
  let closed = false;

  const server = createServer((req, res) => {
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify({ status: 'ok', version: '1.0.0' }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  const wss = new WebSocketServer({
    server,
    maxPayload: LIMITS.MAX_WS_PAYLOAD_BYTES,
  });

  function countSessionSubscribers(sessionId: string): number {
    let count = 0;
    wss.clients.forEach((client) => {
      const st = clientStates.get(client);
      if (st?.authenticated && st.subscribedSessions.has(sessionId)) {
        count += 1;
      }
    });
    return count;
  }

  function pruneTerminalSessionLifecycle(): void {
    if (sessionLifecycle.size <= LIMITS.MAX_IDEMPOTENCY_KEYS) return;
    for (const [sid, lifecycle] of sessionLifecycle) {
      if (isSessionTerminal(lifecycle)) {
        sessionLifecycle.delete(sid);
      }
      if (sessionLifecycle.size <= LIMITS.MAX_IDEMPOTENCY_KEYS) break;
    }
  }

  function attachSessionSubscriber(
    state: ClientState,
    sessionId: string,
    allowReopen = false
  ): boolean {
    if (
      !state.subscribedSessions.has(sessionId) &&
      state.subscribedSessions.size >= LIMITS.MAX_SUBSCRIPTIONS_PER_CLIENT
    ) {
      return false;
    }

    const existing = sessionLifecycle.get(sessionId);
    const baseState: SessionLifecycleState =
      existing === undefined || (allowReopen && isSessionTerminal(existing))
        ? 'detached'
        : existing;
    const next = transitionSession(baseState, 'attach');
    if (!next) {
      throw new Error(`Session ${sessionId} cannot accept subscribers in state ${baseState}`);
    }
    sessionLifecycle.set(sessionId, next);
    state.subscribedSessions.add(sessionId);
    pruneTerminalSessionLifecycle();
    return true;
  }

  function detachSessionSubscriber(state: ClientState, sessionId: string): void {
    if (!state.subscribedSessions.delete(sessionId)) return;
    if (countSessionSubscribers(sessionId) === 0) {
      const current = sessionLifecycle.get(sessionId);
      if (current) {
        const next = transitionSession(current, 'detach_last');
        if (next) {
          sessionLifecycle.set(sessionId, next);
        }
      }
    }
  }

  function detachAllForSocket(state: ClientState | undefined): void {
    if (!state) return;
    for (const sid of Array.from(state.subscribedSessions)) {
      detachSessionSubscriber(state, sid);
    }
  }

  function broadcastToSession(sessionId: string, message: ServerMessage): void {
    wss.clients.forEach((client) => {
      const state = clientStates.get(client);
      if (state?.authenticated && state.subscribedSessions.has(sessionId)) {
        send(client, message);
      }
    });
  }

  async function listDirectorySafe(canonicalDirPath: string): Promise<FileEntry[]> {
    const entries = await readdir(canonicalDirPath, { withFileTypes: true });
    const files: FileEntry[] = [];

    for (const entry of entries) {
      if (files.length >= LIMITS.MAX_DIR_ENTRIES) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }

      const fullPath = join(canonicalDirPath, entry.name);
      try {
        const lst = await lstat(fullPath);
        if (lst.isSymbolicLink()) {
          // Verify symlink target stays inside jail; skip escaping or dangling links
          const realTarget = await realpath(fullPath);
          if (!pathJail.isCanonicalPathAllowed(realTarget)) {
            continue;
          }
          const targetStat = await stat(realTarget);
          files.push({
            name: entry.name,
            path: realTarget,
            type: targetStat.isDirectory() ? 'directory' : 'file',
            size: targetStat.size,
            modifiedAt: targetStat.mtime.toISOString(),
          });
        } else {
          files.push({
            name: entry.name,
            path: fullPath,
            type: lst.isDirectory() ? 'directory' : 'file',
            size: lst.size,
            modifiedAt: lst.mtime.toISOString(),
          });
        }
      } catch {
        // Ignore broken symlinks or inaccessible entries without breaking listing
      }
    }

    files.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === 'directory' ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });

    return files;
  }

  async function createSafeGit(
    canonicalProjectPath: string,
    operation: 'git-status' | 'git-diff'
  ): Promise<SimpleGit> {
    const dirInfo = await stat(canonicalProjectPath);
    if (!dirInfo.isDirectory()) {
      throw new PathAccessError('Project path must be a directory', 'INVALID_PATH');
    }

    const ceilingDirs = pathJail.allowedRoots.map((root) => dirname(root));
    const gitEnv = buildSanitizedGitEnv(process.env, ceilingDirs);
    const git = simpleGit({
      baseDir: canonicalProjectPath,
      config: [
        'core.fsmonitor=false',
        'core.hooksPath=/dev/null',
        'core.pager=cat',
        'diff.external=',
      ],
    }).env(gitEnv);

    const rawTopLevel = (await git.revparse(['--show-toplevel'])).trim();
    if (!rawTopLevel) {
      throw new PathAccessError(`Access denied: ${operation} could not determine repository root`);
    }
    const canonicalTopLevel = await realpath(rawTopLevel);
    if (!pathJail.isCanonicalPathAllowed(canonicalTopLevel)) {
      throw new PathAccessError(
        `Access denied: ${operation} repository root is outside permitted directories`
      );
    }

    return git;
  }

  async function getGitStatusSafe(canonicalProjectPath: string): Promise<{ path: string; status: GitStatus }> {
    const git = await createSafeGit(canonicalProjectPath, 'git-status');
    const status = await git.status();

    return {
      path: canonicalProjectPath,
      status: {
        current: status.current,
        tracking: status.tracking,
        ahead: status.ahead,
        behind: status.behind,
        staged: status.staged,
        modified: status.modified,
        deleted: status.deleted,
        untracked: status.not_added,
        conflicted: status.conflicted,
      },
    };
  }

  async function getGitDiffSafe(canonicalProjectPath: string, file?: string): Promise<string> {
    const git = await createSafeGit(canonicalProjectPath, 'git-diff');
    let diff: string;
    if (file !== undefined) {
      const validFile = validateRelativeGitFile(file);
      if (!validFile) {
        throw new PathAccessError('Invalid relative git file path', 'INVALID_PATH');
      }
      // Verify target file stays within project root (blocks traversal & symlink escape)
      await pathJail.resolveContainedSubpath(canonicalProjectPath, validFile, 'git-diff');
      diff = await git.diff(['--no-ext-diff', '--no-textconv', '--', validFile]);
    } else {
      diff = await git.diff(['--no-ext-diff', '--no-textconv', '--']);
    }

    if (Buffer.byteLength(diff, 'utf8') > LIMITS.MAX_GIT_DIFF_BYTES) {
      return (
        Buffer.from(diff, 'utf8').subarray(0, LIMITS.MAX_GIT_DIFF_BYTES).toString('utf8') +
        '\n\n... [diff truncated at server limit] ...'
      );
    }
    return diff;
  }

  async function resolveMessageJailedPath(message: ClientMessage): Promise<string | undefined> {
    switch (message.type) {
      case 'start':
        return pathJail.resolveExistingPath(message.projectPath, 'start');
      case 'read-file':
        return pathJail.resolveExistingPath(message.path, 'read');
      case 'write-file':
        return pathJail.resolveWritablePath(message.path, 'write');
      case 'list-files':
        return pathJail.resolveExistingPath(message.path, 'list');
      case 'git-status':
        return pathJail.resolveExistingPath(message.projectPath, 'git-status');
      case 'git-diff':
        return pathJail.resolveExistingPath(message.projectPath, 'git-diff');
      default:
        return undefined;
    }
  }

  function sendErrorFrame(ws: WebSocket, error: unknown, idempotencyKey?: string): void {
    const code = error instanceof PathAccessError ? error.code : undefined;
    const errorMessage = error instanceof Error ? error.message : 'Request failed';
    send(ws, {
      type: 'error',
      message: errorMessage,
      ...(code !== undefined ? { code } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });
  }

  async function handleMessage(ws: WebSocket, raw: RawData): Promise<void> {
    const state = clientStates.get(ws);
    if (!state) return;

    // Rate limit per socket
    if (!checkRateLimit(state, Date.now())) {
      send(ws, { type: 'error', message: 'Rate limit exceeded', code: 'RATE_LIMITED' });
      return;
    }

    const rawText = rawDataToString(raw);
    if (Buffer.byteLength(rawText, 'utf8') > LIMITS.MAX_WS_PAYLOAD_BYTES) {
      send(ws, { type: 'error', message: 'Message exceeds maximum payload size', code: 'PAYLOAD_TOO_LARGE' });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      send(ws, { type: 'error', message: 'Invalid JSON', code: 'INVALID_JSON' });
      return;
    }

    const validated = parseClientMessage(parsedJson);
    if (!validated.ok) {
      send(ws, { type: 'error', message: validated.error, code: 'INVALID_MESSAGE' });
      return;
    }
    const message = validated.value;
    const idempotencyKey =
      message.type === 'start' || message.type === 'input' ? message.idempotencyKey : undefined;

    // Canonical policy enforcement: fail closed on ANY unauthenticated client message
    if (!isMessageAuthorized(state.authenticated, message.type)) {
      send(ws, {
        type: 'error',
        message: 'Authentication required',
        code: 'AUTH_REQUIRED',
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      });
      ws.close(4001, 'Authentication required');
      return;
    }

    // Canonical policy enforcement: reject state-mutating operations once server shutdown starts
    if (closed && messageMutatesState(message.type)) {
      send(ws, {
        type: 'error',
        message: 'Server is shutting down',
        code: 'SERVER_SHUTTING_DOWN',
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      });
      return;
    }

    // Reserve idempotency key SYNCHRONOUSLY BEFORE any await so concurrent duplicates coalesce
    let acquiredReservation: Extract<IdempotencyReservation, { readonly status: 'acquired' }> | null =
      null;
    if (idempotencyKey !== undefined) {
      const dedupeKey =
        message.type === 'start'
          ? `start:${idempotencyKey}`
          : `input:${message.type === 'input' ? message.sessionId : ''}:${idempotencyKey}`;

      let reservation: IdempotencyReservation;
      try {
        reservation = idempotencyStore.begin(dedupeKey);
      } catch (err) {
        sendErrorFrame(ws, err, idempotencyKey);
        return;
      }

      if (reservation.status === 'hit') {
        if (message.type === 'start') {
          try {
            attachSessionSubscriber(state, reservation.record.sessionId, true);
          } catch {
            // Best effort subscribe on duplicate ack
          }
        }
        send(ws, {
          type: 'ack',
          idempotencyKey,
          sessionId: reservation.record.sessionId,
          duplicate: true,
        });
        return;
      }

      if (reservation.status === 'in-flight') {
        try {
          const settled = await reservation.promise;
          if (message.type === 'start') {
            try {
              attachSessionSubscriber(state, settled.sessionId, true);
            } catch {
              // Best effort subscribe on duplicate ack
            }
          }
          send(ws, {
            type: 'ack',
            idempotencyKey,
            sessionId: settled.sessionId,
            duplicate: true,
          });
        } catch (err) {
          sendErrorFrame(ws, err, idempotencyKey);
        }
        return;
      }

      acquiredReservation = reservation;
    }

    let reservationCommitted = false;
    try {
      // Canonical policy enforcement: every path-jailed message resolves through PathJail first
      let jailedPath: string | undefined;
      if (messageRequiresPathJail(message.type)) {
        jailedPath = await resolveMessageJailedPath(message);
        if (!jailedPath) {
          throw new PathAccessError(`Path jail verification failed for ${message.type}`);
        }
      }

      switch (message.type) {
        case 'ping': {
          send(ws, { type: 'pong' });
          break;
        }

        case 'start': {
          const canonicalProjectPath = jailedPath!;
          const sessionId = await processManager.startSession(
            canonicalProjectPath,
            message.resume
          );
          attachSessionSubscriber(state, sessionId, true);

          if (acquiredReservation && idempotencyKey !== undefined) {
            acquiredReservation.commit(sessionId);
            reservationCommitted = true;
            send(ws, {
              type: 'ack',
              idempotencyKey,
              sessionId,
              duplicate: false,
            });
          }
          send(ws, {
            type: 'session-created',
            sessionId,
            projectPath: canonicalProjectPath,
          });
          break;
        }

        case 'stop': {
          processManager.stopSession(message.sessionId);
          const curLifecycle = sessionLifecycle.get(message.sessionId) ?? 'detached';
          const closingLifecycle = transitionSession(curLifecycle, 'close_req');
          if (closingLifecycle) {
            sessionLifecycle.set(message.sessionId, closingLifecycle);
          }
          detachSessionSubscriber(state, message.sessionId);
          send(ws, { type: 'session-ended', sessionId: message.sessionId });
          break;
        }

        case 'input': {
          if (!processManager.isRunning(message.sessionId)) {
            let cached = sessionManager.getCachedSession(message.sessionId);
            if (!cached) {
              const allSessions = await sessionManager.getAllSessions();
              cached = allSessions.find((s) => s.id === message.sessionId);
            }
            if (!cached) {
              throw new Error(`Session ${message.sessionId} not found`);
            }
            const canonicalPath = await pathJail.resolveExistingPath(
              cached.projectPath,
              'auto-resume'
            );
            await processManager.ensureSessionRunning(canonicalPath, message.sessionId);
            attachSessionSubscriber(state, message.sessionId, true);
            send(ws, {
              type: 'session-created',
              sessionId: message.sessionId,
              projectPath: canonicalPath,
            });
          }

          processManager.sendInput(message.sessionId, message.content);
          if (acquiredReservation && idempotencyKey !== undefined) {
            acquiredReservation.commit(message.sessionId);
            reservationCommitted = true;
            send(ws, {
              type: 'ack',
              idempotencyKey,
              sessionId: message.sessionId,
              duplicate: false,
            });
          }
          break;
        }

        case 'subscribe': {
          if (!attachSessionSubscriber(state, message.sessionId, true)) {
            send(ws, {
              type: 'error',
              message: 'Maximum subscriptions per connection reached',
              code: 'SUBSCRIPTION_LIMIT',
            });
          }
          break;
        }

        case 'unsubscribe': {
          detachSessionSubscriber(state, message.sessionId);
          break;
        }

        case 'list-sessions': {
          const sessions = await sessionManager.getAllSessions();
          send(ws, { type: 'sessions-list', sessions });
          break;
        }

        case 'list-projects': {
          const projects = await sessionManager.discoverProjects();
          send(ws, { type: 'projects-list', projects });
          break;
        }

        case 'get-session-messages': {
          let session = sessionManager.getCachedSession(message.sessionId);
          if (!session) {
            const allSessions = await sessionManager.getAllSessions();
            session = allSessions.find((s) => s.id === message.sessionId);
          }
          if (!session) {
            send(ws, { type: 'error', message: `Session not found: ${message.sessionId}`, code: 'NOT_FOUND' });
            break;
          }
          const messages = await sessionManager.getSessionMessages(
            message.sessionId,
            session.projectId
          );
          send(ws, { type: 'session-messages', sessionId: message.sessionId, messages });
          break;
        }

        case 'read-file': {
          const canonicalPath = jailedPath!;
          const fileStats = await stat(canonicalPath);
          if (!fileStats.isFile()) {
            throw new PathAccessError('Target path is not a regular file', 'INVALID_PATH');
          }
          if (fileStats.size > LIMITS.MAX_FILE_READ_BYTES) {
            throw new PathAccessError(
              `File exceeds maximum readable size (${LIMITS.MAX_FILE_READ_BYTES} bytes)`,
              'FILE_TOO_LARGE'
            );
          }
          const content = await readFile(canonicalPath, 'utf-8');
          send(ws, { type: 'file-content', path: message.path, content });
          break;
        }

        case 'write-file': {
          const byteLen = Buffer.byteLength(message.content, 'utf8');
          if (byteLen > LIMITS.MAX_FILE_WRITE_BYTES) {
            throw new PathAccessError(
              `File exceeds maximum writable size (${LIMITS.MAX_FILE_WRITE_BYTES} bytes)`,
              'FILE_TOO_LARGE'
            );
          }
          const canonicalTarget = jailedPath!;
          await writeFile(canonicalTarget, message.content, 'utf-8');
          send(ws, { type: 'file-saved', path: message.path });
          break;
        }

        case 'list-files': {
          const canonicalDir = jailedPath!;
          const dirStats = await stat(canonicalDir);
          if (!dirStats.isDirectory()) {
            throw new PathAccessError('Target path is not a directory', 'INVALID_PATH');
          }
          const files = await listDirectorySafe(canonicalDir);
          send(ws, { type: 'file-list', path: message.path, files });
          break;
        }

        case 'git-status': {
          const result = await getGitStatusSafe(jailedPath!);
          send(ws, {
            type: 'git-status-result',
            projectPath: message.projectPath,
            status: result.status,
          });
          break;
        }

        case 'git-diff': {
          const diff = await getGitDiffSafe(jailedPath!, message.file);
          send(ws, {
            type: 'git-diff-result',
            projectPath: message.projectPath,
            ...(message.file !== undefined ? { file: message.file } : {}),
            diff,
          });
          break;
        }
      }
    } catch (error) {
      if (acquiredReservation && !reservationCommitted) {
        acquiredReservation.abort(error);
      }
      sendErrorFrame(ws, error, idempotencyKey);
    } finally {
      if (acquiredReservation && !reservationCommitted) {
        acquiredReservation.abort(new Error('Request terminated before completion'));
      }
    }
  }

  // Heartbeat loop to evict half-open dead WebSocket connections
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? LIMITS.WS_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimer =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          wss.clients.forEach((ws) => {
            const state = clientStates.get(ws);
            if (!state) return;
            if (!state.alive) {
              ws.terminate();
              return;
            }
            state.alive = false;
            try {
              ws.ping();
            } catch {
              ws.terminate();
            }
          });
        }, heartbeatIntervalMs)
      : null;
  heartbeatTimer?.unref();

  wss.on('connection', (ws, req) => {
    // 1. Validate Origin header when ALLOWED_ORIGINS is configured
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (!isOriginAllowed(origin, authConfig.allowedOrigins)) {
      send(ws, { type: 'error', message: 'Origin not allowed', code: 'ORIGIN_DENIED' });
      ws.close(4003, 'Origin not allowed');
      return;
    }

    // 2. Extract and verify authentication token (fail closed!)
    let token = '';
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const authHeader =
        typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      token = url.searchParams.get('token') || authHeader;
    } catch {
      token = '';
    }

    const authResult = verifyAuthToken(token, authConfig);
    if (!authResult.ok) {
      send(ws, { type: 'error', message: authResult.message, code: 'AUTH_REQUIRED' });
      ws.close(4001, 'Authentication required');
      return;
    }

    clientStates.set(ws, {
      authenticated: true,
      alive: true,
      subscribedSessions: new Set(),
      rateWindowStart: Date.now(),
      rateWindowCount: 0,
    });

    send(ws, { type: 'connected', version: '1.0.0' });

    ws.on('pong', () => {
      const state = clientStates.get(ws);
      if (state) state.alive = true;
    });

    ws.on('message', (data) => {
      const state = clientStates.get(ws);
      if (state) state.alive = true;
      void handleMessage(ws, data);
    });

    ws.on('close', () => {
      detachAllForSocket(clientStates.get(ws));
      clientStates.delete(ws);
    });

    ws.on('error', () => {
      detachAllForSocket(clientStates.get(ws));
      clientStates.delete(ws);
    });
  });

  // Forward process manager events
  processManager.on('output', ({ sessionId, content, stream }: { sessionId: string; content: string; stream: boolean }) => {
    broadcastToSession(sessionId, { type: 'output', sessionId, content, stream });
  });

  processManager.on('session-ended', ({ sessionId }: { sessionId: string }) => {
    const cur = sessionLifecycle.get(sessionId);
    if (cur !== undefined && !isSessionTerminal(cur)) {
      const closing = cur === 'closing' ? cur : (transitionSession(cur, 'close_req') ?? cur);
      const closedState = transitionSession(closing, 'close_done');
      if (closedState && isSessionTerminal(closedState)) {
        sessionLifecycle.set(sessionId, closedState);
      }
    }
    broadcastToSession(sessionId, { type: 'session-ended', sessionId });
  });

  processManager.on('error', ({ sessionId, error }: { sessionId: string; error: string }) => {
    broadcastToSession(sessionId, { type: 'error', message: error });
  });

  sessionManager.on('sessions-updated', (sessions) => {
    wss.clients.forEach((client: WebSocket) => {
      const state = clientStates.get(client);
      if (state?.authenticated) {
        send(client, { type: 'sessions-list', sessions });
      }
    });
  });

  if (options.watchSessions !== false) {
    sessionManager.startWatching();
  }

  return {
    server,
    wss,
    pathJail,
    sessionManager,
    processManager,
    authConfig,
    start(): Promise<{ port: number }> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve({ port: boundPort });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        if (host) {
          server.listen(port, host);
        } else {
          server.listen(port);
        }
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;

      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }

      await sessionManager.stopWatching();
      await processManager.cleanup();

      wss.clients.forEach((client) => {
        try {
          client.close(1001, 'Server shutting down');
        } catch {
          client.terminate();
        }
      });

      await new Promise<void>((resolve) => {
        wss.close(() => {
          if (server.listening) {
            server.close(() => resolve());
          } else {
            resolve();
          }
        });
      });
    },
  };
}
