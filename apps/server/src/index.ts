import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import { config } from 'dotenv';
import jwt from 'jsonwebtoken';
import { readFile, writeFile, readdir, stat } from 'fs/promises';
import { join, relative, resolve, normalize } from 'path';
import { homedir } from 'os';
import simpleGit from 'simple-git';
import type {
  ClientMessage,
  ServerMessage,
  GitStatus,
  FileEntry,
} from '@claude-code-mobile/shared';
import { SessionManager } from './session-manager.js';
import { ProcessManager } from './process-manager.js';

// Load environment variables
config();

const PORT = parseInt(process.env.PORT || '8080', 10);
const JWT_SECRET = process.env.JWT_SECRET || 'development-secret-change-in-production';
const API_KEY = process.env.API_KEY || '';

// Allowed base directories for file operations (security)
const ALLOWED_PATHS = [
  homedir(),
  '/tmp',
  process.env.PROJECTS_DIR || '/root',
].map(p => resolve(normalize(p)));

/**
 * Validate that a path is within allowed directories
 * Prevents path traversal attacks
 */
function isPathAllowed(filePath: string): boolean {
  const normalized = resolve(normalize(filePath));
  return ALLOWED_PATHS.some(allowed => normalized.startsWith(allowed));
}

/**
 * Validate path and throw if not allowed
 */
function validatePath(filePath: string, operation: string): void {
  if (!isPathAllowed(filePath)) {
    throw new Error(`Access denied: ${operation} not allowed for path outside permitted directories`);
  }
}

// Initialize managers
const sessionManager = new SessionManager();
const processManager = new ProcessManager({
  claudePath: process.env.CLAUDE_PATH || 'claude',
  maxConcurrentSessions: parseInt(process.env.MAX_SESSIONS || '5', 10),
});

// Create HTTP server for WebSocket upgrade
const server = createServer((req, res) => {
  // Health check endpoint
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', version: '1.0.0' }));
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// Create WebSocket server
const wss = new WebSocketServer({ server });

// Client connection state
interface ClientState {
  authenticated: boolean;
  subscribedSessions: Set<string>;
}

const clientStates = new WeakMap<WebSocket, ClientState>();

/**
 * Authenticate a connection
 */
function authenticate(token: string): boolean {
  // Simple API key authentication for single-user mode
  if (API_KEY && token === API_KEY) {
    return true;
  }

  // JWT authentication (for future multi-user support)
  if (token.startsWith('Bearer ')) {
    try {
      jwt.verify(token.slice(7), JWT_SECRET);
      return true;
    } catch {
      return false;
    }
  }

  // Allow unauthenticated in development mode
  if (process.env.NODE_ENV === 'development' && !API_KEY) {
    return true;
  }

  return false;
}

/**
 * Send a message to a WebSocket client
 */
function send(ws: WebSocket, message: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

/**
 * Broadcast a message to all authenticated clients subscribed to a session
 */
function broadcastToSession(sessionId: string, message: ServerMessage): void {
  wss.clients.forEach((client) => {
    const state = clientStates.get(client);
    if (state?.authenticated && state.subscribedSessions.has(sessionId)) {
      send(client, message);
    }
  });
}

/**
 * Handle incoming client messages
 */
async function handleMessage(ws: WebSocket, data: string): Promise<void> {
  const state = clientStates.get(ws);
  if (!state) {
    console.log('[Server] No client state found for message');
    return;
  }

  let message: ClientMessage;
  try {
    message = JSON.parse(data) as ClientMessage;
  } catch {
    send(ws, { type: 'error', message: 'Invalid JSON' });
    return;
  }

  console.log('[Server] Received message type:', message.type);

  try {
    switch (message.type) {
      case 'start': {
        const sessionId = await processManager.startSession(
          message.projectPath,
          message.resume
        );
        state.subscribedSessions.add(sessionId);
        send(ws, {
          type: 'session-created',
          sessionId,
          projectPath: message.projectPath,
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
        // Check if session is running, if not auto-resume it
        if (!processManager.isRunning(message.sessionId)) {
          console.log('[Server] Session not running, attempting to resume:', message.sessionId);
          const session = sessionManager.getCachedSession(message.sessionId);
          if (session) {
            console.log('[Server] Found cached session, resuming in project:', session.projectPath);
            await processManager.startSession(session.projectPath, message.sessionId);
            state.subscribedSessions.add(message.sessionId);
            send(ws, {
              type: 'session-created',
              sessionId: message.sessionId,
              projectPath: session.projectPath,
            });
            // Give CLI a moment to start up before sending input
            await new Promise(resolve => setTimeout(resolve, 500));
          } else {
            throw new Error(`Session ${message.sessionId} not found in cache`);
          }
        }
        processManager.sendInput(message.sessionId, message.content);
        break;
      }

      case 'subscribe': {
        state.subscribedSessions.add(message.sessionId);
        break;
      }

      case 'unsubscribe': {
        state.subscribedSessions.delete(message.sessionId);
        break;
      }

      case 'list-sessions': {
        console.log('[Server] Getting all sessions...');
        const sessions = await sessionManager.getAllSessions();
        console.log('[Server] Found', sessions.length, 'sessions');
        send(ws, { type: 'sessions-list', sessions });
        break;
      }

      case 'list-projects': {
        console.log('[Server] Getting all projects...');
        const projects = await sessionManager.discoverProjects();
        console.log('[Server] Found', projects.length, 'projects');
        send(ws, { type: 'projects-list', projects });
        break;
      }

      case 'get-session-messages': {
        console.log('[Server] Getting messages for session:', message.sessionId);
        // Find the session to get its projectId
        const session = sessionManager.getCachedSession(message.sessionId);
        if (session) {
          const messages = await sessionManager.getSessionMessages(message.sessionId, session.projectId);
          console.log('[Server] Found', messages.length, 'messages');
          send(ws, { type: 'session-messages', sessionId: message.sessionId, messages });
        } else {
          // Try to find the session file by scanning all projects
          const allSessions = await sessionManager.getAllSessions();
          const targetSession = allSessions.find(s => s.id === message.sessionId);
          if (targetSession) {
            const messages = await sessionManager.getSessionMessages(message.sessionId, targetSession.projectId);
            console.log('[Server] Found', messages.length, 'messages');
            send(ws, { type: 'session-messages', sessionId: message.sessionId, messages });
          } else {
            send(ws, { type: 'error', message: `Session not found: ${message.sessionId}` });
          }
        }
        break;
      }

      case 'read-file': {
        validatePath(message.path, 'read');
        const content = await readFile(message.path, 'utf-8');
        send(ws, { type: 'file-content', path: message.path, content });
        break;
      }

      case 'write-file': {
        validatePath(message.path, 'write');
        await writeFile(message.path, message.content, 'utf-8');
        send(ws, { type: 'file-saved', path: message.path });
        break;
      }

      case 'list-files': {
        validatePath(message.path, 'list');
        const files = await listDirectory(message.path);
        send(ws, { type: 'file-list', path: message.path, files });
        break;
      }

      case 'git-status': {
        const status = await getGitStatus(message.projectPath);
        send(ws, { type: 'git-status-result', projectPath: message.projectPath, status });
        break;
      }

      case 'git-diff': {
        const diff = await getGitDiff(message.projectPath, message.file);
        send(ws, { type: 'git-diff-result', projectPath: message.projectPath, file: message.file, diff });
        break;
      }

      default:
        send(ws, { type: 'error', message: `Unknown message type` });
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('[Server] Error handling message:', errorMessage);
    if (error instanceof Error && error.stack) {
      console.error('[Server] Stack:', error.stack);
    }
    send(ws, { type: 'error', message: errorMessage });
  }
}

/**
 * List directory contents
 */
async function listDirectory(path: string): Promise<FileEntry[]> {
  const entries = await readdir(path, { withFileTypes: true });
  const files: FileEntry[] = [];

  for (const entry of entries) {
    // Skip hidden files and common ignores
    if (entry.name.startsWith('.') || entry.name === 'node_modules') {
      continue;
    }

    const fullPath = join(path, entry.name);
    const stats = await stat(fullPath);

    files.push({
      name: entry.name,
      path: fullPath,
      type: entry.isDirectory() ? 'directory' : 'file',
      size: stats.size,
      modifiedAt: stats.mtime.toISOString(),
    });
  }

  // Sort: directories first, then alphabetically
  files.sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === 'directory' ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  return files;
}

/**
 * Get git status for a project
 */
async function getGitStatus(projectPath: string): Promise<GitStatus> {
  const git = simpleGit(projectPath);
  const status = await git.status();

  return {
    current: status.current,
    tracking: status.tracking,
    ahead: status.ahead,
    behind: status.behind,
    staged: status.staged,
    modified: status.modified,
    deleted: status.deleted,
    untracked: status.not_added,
    conflicted: status.conflicted,
  };
}

/**
 * Get git diff for a project or specific file
 */
async function getGitDiff(projectPath: string, file?: string): Promise<string> {
  const git = simpleGit(projectPath);

  if (file) {
    return git.diff(['--', file]);
  }

  return git.diff();
}

// Handle WebSocket connections
wss.on('connection', (ws, req) => {
  console.log('[Server] New connection from', req.socket.remoteAddress);

  // Get token from query string or headers
  const url = new URL(req.url || '', `http://localhost:${PORT}`);
  const token = url.searchParams.get('token') ||
    req.headers.authorization ||
    '';

  const authenticated = authenticate(token);

  // Initialize client state
  clientStates.set(ws, {
    authenticated,
    subscribedSessions: new Set(),
  });

  if (!authenticated && API_KEY) {
    send(ws, { type: 'error', message: 'Authentication required', code: 'AUTH_REQUIRED' });
    ws.close(4001, 'Authentication required');
    return;
  }

  // Send welcome message
  send(ws, { type: 'connected', version: '1.0.0' });

  // Handle messages
  ws.on('message', (data) => {
    handleMessage(ws, data.toString());
  });

  // Handle close
  ws.on('close', () => {
    console.log('[Server] Client disconnected');
    clientStates.delete(ws);
  });

  // Handle errors
  ws.on('error', (error) => {
    console.error('[Server] WebSocket error:', error);
  });
});

// Forward process manager events to WebSocket clients
processManager.on('output', ({ sessionId, content, stream }) => {
  console.log(`[Server] Output from ${sessionId}: ${content.slice(0, 50)}...`);
  broadcastToSession(sessionId, { type: 'output', sessionId, content, stream });
});

processManager.on('session-ended', ({ sessionId }) => {
  broadcastToSession(sessionId, { type: 'session-ended', sessionId });
});

processManager.on('error', ({ sessionId, error }) => {
  broadcastToSession(sessionId, { type: 'error', message: error });
});

// Forward session manager events
sessionManager.on('sessions-updated', (sessions) => {
  wss.clients.forEach((client: WebSocket) => {
    const state = clientStates.get(client);
    if (state?.authenticated) {
      send(client, { type: 'sessions-list', sessions });
    }
  });
});

// Start watching for session changes
sessionManager.startWatching();

// Graceful shutdown
async function shutdown(): Promise<void> {
  console.log('\n[Server] Shutting down...');

  sessionManager.stopWatching();
  await processManager.cleanup();

  wss.close(() => {
    server.close(() => {
      console.log('[Server] Shutdown complete');
      process.exit(0);
    });
  });

  // Force exit after timeout
  setTimeout(() => {
    console.log('[Server] Forcing exit');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Start server
server.listen(PORT, () => {
  console.log(`[Server] Claude Code Mobile server running on port ${PORT}`);
  console.log(`[Server] WebSocket endpoint: ws://localhost:${PORT}`);
  console.log(`[Server] Health check: http://localhost:${PORT}/health`);

  if (!API_KEY) {
    console.log('[Server] WARNING: No API_KEY set - running in development mode without authentication');
  }
});
