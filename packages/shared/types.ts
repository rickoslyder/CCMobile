import type { ProcessLifecycleState } from './state-machines.js';

// ============================================================================
// WebSocket Message Protocol
// ============================================================================

// Client → Server messages
export type ClientMessage =
  | { type: 'input'; sessionId: string; content: string; idempotencyKey?: string }
  | { type: 'start'; projectPath: string; resume?: string; idempotencyKey?: string }
  | { type: 'stop'; sessionId: string }
  | { type: 'subscribe'; sessionId: string }
  | { type: 'unsubscribe'; sessionId: string }
  | { type: 'list-sessions' }
  | { type: 'list-projects' }
  | { type: 'get-session-messages'; sessionId: string }
  | { type: 'read-file'; path: string }
  | { type: 'write-file'; path: string; content: string }
  | { type: 'list-files'; path: string }
  | { type: 'git-status'; projectPath: string }
  | { type: 'git-diff'; projectPath: string; file?: string }
  | { type: 'ping' };

// Server → Client messages
export type ServerMessage =
  | { type: 'output'; sessionId: string; content: string; stream: boolean }
  | { type: 'status'; sessionId: string; status: SessionStatus }
  | { type: 'session-created'; sessionId: string; projectPath: string }
  | { type: 'session-ended'; sessionId: string }
  | { type: 'sessions-list'; sessions: Session[] }
  | { type: 'projects-list'; projects: Project[] }
  | { type: 'session-messages'; sessionId: string; messages: ParsedMessage[] }
  | { type: 'file-content'; path: string; content: string }
  | { type: 'file-saved'; path: string }
  | { type: 'file-list'; path: string; files: FileEntry[] }
  | { type: 'git-status-result'; projectPath: string; status: GitStatus }
  | { type: 'git-diff-result'; projectPath: string; file?: string; diff: string }
  | { type: 'ack'; idempotencyKey: string; sessionId: string; duplicate: boolean }
  | { type: 'pong' }
  | { type: 'error'; message: string; code?: string; idempotencyKey?: string }
  | { type: 'connected'; version: string };

// ============================================================================
// Session & Project Types
// ============================================================================

export type SessionStatus = 'running' | 'idle' | 'error' | 'stopped';

export function processStateToSessionStatus(state: ProcessLifecycleState): SessionStatus {
  switch (state) {
    case 'idle':
      return 'idle';
    case 'starting':
    case 'running':
      return 'running';
    case 'interrupting':
    case 'exited':
      return 'stopped';
    case 'failed':
      return 'error';
  }
}

export interface Session {
  id: string;
  projectId: string;
  projectPath: string;
  projectName: string;
  lastMessage: string;
  lastMessageTimestamp: string;
  messageCount: number;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface Project {
  id: string;  // Hash from claude
  path: string;
  name: string;
  sessionCount: number;
  lastActivity: string;
}

// ============================================================================
// JSONL Session Entry Types (from ~/.claude/projects)
// ============================================================================

export interface SessionEntry {
  type: 'user' | 'assistant' | 'system';
  message: {
    role: string;
    content: string | ContentBlock[];
  };
  timestamp: string;
  uuid?: string;
  parentUuid?: string;
}

export interface ContentBlock {
  type: 'text' | 'tool_use' | 'tool_result';
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;  // For tool_result blocks
  content?: string | ContentBlock[];  // For tool_result content
}

export interface ParsedMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: Date;
  toolUses?: ToolUse[];
}

export interface ToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
  result?: string;  // The tool result content
  isError?: boolean;  // Whether the tool execution failed
}

// ============================================================================
// File System Types
// ============================================================================

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  modifiedAt?: string;
}

// ============================================================================
// Git Types
// ============================================================================

export interface GitStatus {
  current: string | null;
  tracking: string | null;
  ahead: number;
  behind: number;
  staged: string[];
  modified: string[];
  deleted: string[];
  untracked: string[];
  conflicted: string[];
}

// ============================================================================
// Auth & Push Types
// ============================================================================

export interface AuthToken {
  token: string;
  expiresAt: number;
}

export interface ValidatedPushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
}

// ============================================================================
// Quick Actions / Prompt Templates
// ============================================================================

export interface QuickAction {
  id: string;
  label: string;
  icon: string;
  template: string;
  category?: string;
  projectId?: string;  // null = global
}

export const DEFAULT_QUICK_ACTIONS: QuickAction[] = [
  {
    id: 'explain',
    label: 'Explain Code',
    icon: 'lightbulb',
    template: 'Explain what this code does:\n\n```\n{selection}\n```',
    category: 'understand',
  },
  {
    id: 'fix-error',
    label: 'Fix Error',
    icon: 'wrench',
    template: 'Fix this error:\n\n{error}',
    category: 'fix',
  },
  {
    id: 'write-tests',
    label: 'Write Tests',
    icon: 'flask',
    template: 'Write comprehensive tests for this function:\n\n{selection}',
    category: 'test',
  },
  {
    id: 'refactor',
    label: 'Refactor',
    icon: 'recycle',
    template: 'Refactor this code for better readability and maintainability:\n\n{selection}',
    category: 'improve',
  },
  {
    id: 'document',
    label: 'Add Docs',
    icon: 'file-text',
    template: 'Add comprehensive documentation to this code:\n\n{selection}',
    category: 'document',
  },
  {
    id: 'review',
    label: 'Code Review',
    icon: 'eye',
    template: 'Review this code for bugs, security issues, and improvements:\n\n{selection}',
    category: 'review',
  },
];

// ============================================================================
// Context Management (Conare-like)
// ============================================================================

export interface ContextItem {
  id: string;
  type: 'file' | 'url' | 'pdf' | 'text';
  name: string;
  content: string;
  enabled: boolean;
  projectId?: string;  // null = global
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// Usage & Cost Tracking
// ============================================================================

export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  estimatedCost: number;
}

export const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  'claude-sonnet-4-20250514': { input: 3, output: 15 },
  'claude-opus-4-20250514': { input: 15, output: 75 },
  'claude-haiku-3-5-20241022': { input: 0.80, output: 4 },
};

// ============================================================================
// Constants
// ============================================================================

export const CLAUDE_PROJECTS_DIR = '.claude/projects';
export const DEFAULT_WS_PORT = 8080;
export const DEFAULT_WEB_PORT = 3000;
