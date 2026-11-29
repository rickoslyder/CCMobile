import type { ChildProcess } from 'node:child_process';
import { delimiter } from 'node:path';
import { validateSessionId } from '@claude-code-mobile/shared';

const SERVER_SECRET_ENV_KEYS = new Set([
  'API_KEY',
  'JWT_SECRET',
  'VAPID_PRIVATE_KEY',
  'VAPID_PUBLIC_KEY',
  'VAPID_EMAIL',
  'PUSH_API_SECRET',
  'ALLOWED_ORIGINS',
]);

const GIT_SENSITIVE_OR_OVERRIDE_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_EXTERNAL_DIFF',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_EDITOR',
  'GIT_PAGER',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_OBJECT_DIRECTORY',
  'GIT_REPLACE_REF_BASE',
]);

const DEFAULT_ALLOWED_TOOLS = [
  // File operations
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
  'LS',
  // Bash commands (common patterns)
  'Bash(npm:*)',
  'Bash(npx:*)',
  'Bash(node:*)',
  'Bash(git:*)',
  'Bash(cat:*)',
  'Bash(ls:*)',
  'Bash(find:*)',
  'Bash(grep:*)',
  'Bash(mkdir:*)',
  'Bash(cp:*)',
  'Bash(mv:*)',
  'Bash(rm:*)',
  'Bash(curl:*)',
  'Bash(which:*)',
  'Bash(echo:*)',
  'Bash(pwd:*)',
  'Bash(cd:*)',
  'Bash(chmod:*)',
  'Bash(test:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
  'Bash(wc:*)',
  'Bash(sort:*)',
  'Bash(uniq:*)',
  'Bash(diff:*)',
  'Bash(sed:*)',
  'Bash(awk:*)',
  'Bash(systemctl:*)',
  'Bash(journalctl:*)',
  'Bash(docker:*)',
  'Bash(pip:*)',
  'Bash(python:*)',
  'Bash(python3:*)',
  'Bash(cargo:*)',
  'Bash(go:*)',
  'Bash(make:*)',
  'Bash(cmake:*)',
  // Web operations
  'WebFetch',
  'WebSearch',
  // LSP operations
  'LSP',
  // Task/Agent operations
  'Task',
  // Notebook operations
  'NotebookEdit',
  // MCP tools (allow all)
  'mcp__*',
] as const;

/**
 * Strip server-side authentication and push secrets before spawning child processes.
 * Preserves Claude CLI runtime variables (PATH, HOME, ANTHROPIC_API_KEY, etc.).
 */
export function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SERVER_SECRET_ENV_KEYS.has(key)) continue;
    sanitized[key] = value;
  }
  sanitized.FORCE_COLOR = '0';
  sanitized.TERM = 'dumb';
  return sanitized;
}

/**
 * Sanitized environment for git subprocesses: reuses Layer-0 secret stripping,
 * removes ANTHROPIC_API_KEY and dangerous GIT_* env overrides, disables system gitconfig
 * & interactive prompts, and constrains repository discovery with GIT_CEILING_DIRECTORIES.
 */
export function buildSanitizedGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  ceilingDirectories: readonly string[] = []
): Record<string, string> {
  const childEnv = buildSanitizedChildEnv(baseEnv);
  const gitEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(childEnv)) {
    if (value === undefined) continue;
    if (GIT_SENSITIVE_OR_OVERRIDE_ENV_KEYS.has(key)) continue;
    gitEnv[key] = value;
  }
  gitEnv.GIT_CONFIG_NOSYSTEM = '1';
  gitEnv.GIT_TERMINAL_PROMPT = '0';
  const uniqueCeilings = Array.from(new Set(ceilingDirectories.filter((d) => d.length > 0)));
  if (uniqueCeilings.length > 0) {
    gitEnv.GIT_CEILING_DIRECTORIES = uniqueCeilings.join(delimiter);
  }
  return gitEnv;
}

/**
 * Signal an entire POSIX process group (-pid) when child was spawned with `detached: true`,
 * falling back to direct child signaling on Windows or if the process group already exited.
 */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (process.platform !== 'win32' && pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'ESRCH') {
        // Fall through to direct child kill if group signaling fails
      }
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited
  }
}

export function destroyChildStdio(child: ChildProcess): void {
  try {
    child.stdin?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stdout?.destroy();
  } catch {
    // ignore
  }
  try {
    child.stderr?.destroy();
  } catch {
    // ignore
  }
}

/**
 * Construct validated argv for the Claude CLI without shell interpolation or flag injection.
 */
export function buildClaudeArgs(sessionId: string, resumeSessionId?: string): string[] {
  const validSessionId = validateSessionId(sessionId);
  if (!validSessionId) {
    throw new Error('Invalid sessionId for Claude CLI invocation');
  }

  let validResume: string | undefined;
  if (resumeSessionId !== undefined) {
    const checked = validateSessionId(resumeSessionId);
    if (!checked) {
      throw new Error('Invalid resumeSessionId for Claude CLI invocation');
    }
    validResume = checked;
  }

  const args: string[] = [
    '--print',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--allowedTools',
    DEFAULT_ALLOWED_TOOLS.join(','),
  ];

  if (validResume) {
    args.push('--resume', validResume);
  } else {
    args.push('--session-id', validSessionId);
  }

  return args;
}

/**
 * Bounded streaming line accumulator that prevents unbounded memory growth
 * when a child process emits huge output chunks without newlines.
 */
export class BoundedLineBuffer {
  private buffer = '';
  private readonly maxBytes: number;
  private truncatedCount = 0;

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(1024, maxBytes);
  }

  push(chunk: Buffer | string): string[] {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const combined = this.buffer + text;
    const parts = combined.split('\n');
    let remainder = parts.pop() ?? '';

    const completed: string[] = [];
    for (const line of parts) {
      if (Buffer.byteLength(line, 'utf8') > this.maxBytes) {
        this.truncatedCount += 1;
        completed.push(truncateUtf8(line, this.maxBytes));
      } else {
        completed.push(line);
      }
    }

    if (Buffer.byteLength(remainder, 'utf8') > this.maxBytes) {
      // Flush oversized incomplete line immediately to preserve memory ceiling
      this.truncatedCount += 1;
      completed.push(truncateUtf8(remainder, this.maxBytes));
      remainder = '';
    }

    this.buffer = remainder;
    return completed;
  }

  flush(): string | null {
    const remaining = this.buffer;
    this.buffer = '';
    return remaining.trim().length > 0 ? remaining : null;
  }

  get truncations(): number {
    return this.truncatedCount;
  }
}

function truncateUtf8(str: string, maxBytes: number): string {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  return buf.subarray(0, maxBytes).toString('utf8');
}
