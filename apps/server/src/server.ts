import { createServer, type Server as HttpServer } from 'node:http';
import { lstat, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import simpleGit from 'simple-git';
import {
  LIMITS,
  isMessageAuthorized,
  parseClientMessage,
  type FileEntry,
  type GitStatus,
  type ServerMessage,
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
import { IdempotencyStore } from './primitives/idempotency.js';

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

export function createAppServer(options: AppServerOptions = {}): AppServerHandle {
  const port = options.port ?? parseInt(process.env.PORT || '8080', 10);
  const host = options.host;
  const authConfig = options.authConfig ?? buildAuthConfig(process.env);

  const defaultAllowedPaths = [
    homedir(),
    '/tmp',
    process.env.PROJECTS_DIR || '/root',
  ];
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

  async function getGitStatusSafe(rawProjectPath: string): Promise<{ path: string; status: GitStatus }> {
    const canonicalProjectPath = await pathJail.resolveExistingPath(rawProjectPath, 'git-status');
    const dirInfo = await stat(canonicalProjectPath);
    if (!dirInfo.isDirectory()) {
      throw new PathAccessError('Project path must be a directory', 'INVALID_PATH');
    }

    const git = simpleGit({ baseDir: canonicalProjectPath });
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

  async function getGitDiffSafe(rawProjectPath: string, file?: string): Promise<string> {
    const canonicalProjectPath = await pathJail.resolveExistingPath(rawProjectPath, 'git-diff');
    const dirInfo = await stat(canonicalProjectPath);
    if (!dirInfo.isDirectory()) {
      throw new PathAccessError('Project path must be a directory', 'INVALID_PATH');
    }

    const git = simpleGit({ baseDir: canonicalProjectPath });
    let diff: string;
    if (file !== undefined) {
      // Verify target file stays within project root (blocks traversal & symlink escape)
      await pathJail.resolveContainedSubpath(canonicalProjectPath, file, 'git-diff');
      diff = await git.diff(['--', file]);
    } else {
      diff = await git.diff(['--']);
    }

    if (Buffer.byteLength(diff, 'utf8') > LIMITS.MAX_GIT_DIFF_BYTES) {
      return (
        Buffer.from(diff, 'utf8').subarray(0, LIMITS.MAX_GIT_DIFF_BYTES).toString('utf8') +
        '\n\n... [diff truncated at server limit] ...'
      );
    }
    return diff;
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

    // Canonical policy enforcement: fail closed on ANY unauthenticated client message
    if (!isMessageAuthorized(state.authenticated, message.type)) {
      send(ws, { type: 'error', message: 'Authentication required', code: 'AUTH_REQUIRED' });
      ws.close(4001, 'Authentication required');
      return;
    }

    try {
      switch (message.type) {
        case 'ping': {
          send(ws, { type: 'pong' });
          break;
        }

        case 'start': {
          if (message.idempotencyKey) {
            const seen = idempotencyStore.lookup(`start:${message.idempotencyKey}`);
            if (seen) {
              state.subscribedSessions.add(seen.sessionId);
              send(ws, {
                type: 'ack',
                idempotencyKey: message.idempotencyKey,
                sessionId: seen.sessionId,
                duplicate: true,
              });
              break;
            }
          }

          const canonicalProjectPath = await pathJail.resolveExistingPath(
            message.projectPath,
            'start'
          );
          const sessionId = await processManager.startSession(
            canonicalProjectPath,
            message.resume
          );
          if (state.subscribedSessions.size < LIMITS.MAX_SUBSCRIPTIONS_PER_CLIENT) {
            state.subscribedSessions.add(sessionId);
          }
          if (message.idempotencyKey) {
            idempotencyStore.record(`start:${message.idempotencyKey}`, sessionId);
            send(ws, {
              type: 'ack',
              idempotencyKey: message.idempotencyKey,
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
          state.subscribedSessions.delete(message.sessionId);
          send(ws, { type: 'session-ended', sessionId: message.sessionId });
          break;
        }

        case 'input': {
          if (message.idempotencyKey) {
            const dedupeKey = `input:${message.sessionId}:${message.idempotencyKey}`;
            const seen = idempotencyStore.lookup(dedupeKey);
            if (seen) {
              send(ws, {
                type: 'ack',
                idempotencyKey: message.idempotencyKey,
                sessionId: message.sessionId,
                duplicate: true,
              });
              break;
            }
          }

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
            if (state.subscribedSessions.size < LIMITS.MAX_SUBSCRIPTIONS_PER_CLIENT) {
              state.subscribedSessions.add(message.sessionId);
            }
            send(ws, {
              type: 'session-created',
              sessionId: message.sessionId,
              projectPath: canonicalPath,
            });
          }

          processManager.sendInput(message.sessionId, message.content);
          if (message.idempotencyKey) {
            idempotencyStore.record(
              `input:${message.sessionId}:${message.idempotencyKey}`,
              message.sessionId
            );
            send(ws, {
              type: 'ack',
              idempotencyKey: message.idempotencyKey,
              sessionId: message.sessionId,
              duplicate: false,
            });
          }
          break;
        }

        case 'subscribe': {
          if (
            !state.subscribedSessions.has(message.sessionId) &&
            state.subscribedSessions.size >= LIMITS.MAX_SUBSCRIPTIONS_PER_CLIENT
          ) {
            send(ws, {
              type: 'error',
              message: 'Maximum subscriptions per connection reached',
              code: 'SUBSCRIPTION_LIMIT',
            });
            break;
          }
          state.subscribedSessions.add(message.sessionId);
          break;
        }

        case 'unsubscribe': {
          state.subscribedSessions.delete(message.sessionId);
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
          const canonicalPath = await pathJail.resolveExistingPath(message.path, 'read');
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
          const canonicalTarget = await pathJail.resolveWritablePath(message.path, 'write');
          await writeFile(canonicalTarget, message.content, 'utf-8');
          send(ws, { type: 'file-saved', path: message.path });
          break;
        }

        case 'list-files': {
          const canonicalDir = await pathJail.resolveExistingPath(message.path, 'list');
          const dirStats = await stat(canonicalDir);
          if (!dirStats.isDirectory()) {
            throw new PathAccessError('Target path is not a directory', 'INVALID_PATH');
          }
          const files = await listDirectorySafe(canonicalDir);
          send(ws, { type: 'file-list', path: message.path, files });
          break;
        }

        case 'git-status': {
          const result = await getGitStatusSafe(message.projectPath);
          send(ws, {
            type: 'git-status-result',
            projectPath: message.projectPath,
            status: result.status,
          });
          break;
        }

        case 'git-diff': {
          const diff = await getGitDiffSafe(message.projectPath, message.file);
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
      const code = error instanceof PathAccessError ? error.code : undefined;
      const errorMessage = error instanceof Error ? error.message : 'Request failed';
      send(ws, {
        type: 'error',
        message: errorMessage,
        ...(code !== undefined ? { code } : {}),
      });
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
      clientStates.delete(ws);
    });

    ws.on('error', () => {
      clientStates.delete(ws);
    });
  });

  // Forward process manager events
  processManager.on('output', ({ sessionId, content, stream }: { sessionId: string; content: string; stream: boolean }) => {
    broadcastToSession(sessionId, { type: 'output', sessionId, content, stream });
  });

  processManager.on('session-ended', ({ sessionId }: { sessionId: string }) => {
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

  let closed = false;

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
