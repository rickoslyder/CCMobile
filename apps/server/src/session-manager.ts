import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { watch } from 'chokidar';
import {
  LIMITS,
  isPlainObject,
  validateProjectId,
  validateSessionId,
  type ParsedMessage,
  type Project,
  type Session,
  type ToolUse,
} from '@claude-code-mobile/shared';
import { createPathJail, type PathJail } from './primitives/path-jail.js';

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (isPlainObject(item) && item.type === 'text' && typeof item.text === 'string' && item.text) {
      parts.push(item.text);
    }
  }
  return parts.join('\n');
}

function parseToolResultContent(rawContent: unknown): string {
  if (typeof rawContent === 'string') {
    return rawContent;
  }
  if (Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const item of rawContent) {
      if (isPlainObject(item) && item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

export class SessionManager extends EventEmitter {
  private readonly claudeDir: string;
  private readonly claudeDirJail: PathJail;
  private watcher: ReturnType<typeof watch> | null = null;
  private sessionsCache = new Map<string, Session>();
  private projectsCache = new Map<string, Project>();
  private refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshQueued = false;
  private scanInFlight: Promise<{ projects: Project[]; sessions: Session[] }> | null = null;
  private watcherStopped = false;

  constructor(claudeDir?: string) {
    super();
    this.claudeDir = claudeDir || join(homedir(), '.claude', 'projects');
    this.claudeDirJail = createPathJail([this.claudeDir]);
  }

  /**
   * Start watching for changes in the Claude projects directory
   */
  startWatching(): void {
    if (this.watcher) return;
    this.watcherStopped = false;

    this.watcher = watch(this.claudeDir, {
      persistent: true,
      ignoreInitial: true,
      depth: 2,
      followSymlinks: false,
    });

    this.watcher
      .on('add', (path) => this.scheduleRefresh(path))
      .on('change', (path) => this.scheduleRefresh(path))
      .on('unlink', (path) => this.scheduleRefresh(path));
  }

  /**
   * Stop watching for changes, clear debounce timers, and await any in-flight refresh
   */
  async stopWatching(): Promise<void> {
    this.watcherStopped = true;
    if (this.refreshDebounceTimer) {
      clearTimeout(this.refreshDebounceTimer);
      this.refreshDebounceTimer = null;
    }
    this.refreshQueued = false;

    const activeWatcher = this.watcher;
    this.watcher = null;
    if (activeWatcher) {
      await activeWatcher.close().catch(() => {});
    }

    if (this.refreshInFlight) {
      await this.refreshInFlight.catch(() => {});
    }
  }

  private scheduleRefresh(filePath: string): void {
    if (this.watcherStopped || !filePath.endsWith('.jsonl')) return;
    if (this.refreshDebounceTimer) {
      clearTimeout(this.refreshDebounceTimer);
    }
    this.refreshDebounceTimer = setTimeout(() => {
      this.refreshDebounceTimer = null;
      if (this.watcherStopped) return;
      void this.runCoalescedRefresh();
    }, 200);
    this.refreshDebounceTimer.unref();
  }

  private async runCoalescedRefresh(): Promise<void> {
    if (this.watcherStopped) return;
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return;
    }
    this.refreshInFlight = (async () => {
      try {
        await this.scanAll();
        if (!this.watcherStopped) {
          this.emit('sessions-updated', Array.from(this.sessionsCache.values()));
        }
      } finally {
        this.refreshInFlight = null;
        if (this.refreshQueued && !this.watcherStopped) {
          this.refreshQueued = false;
          void this.runCoalescedRefresh();
        }
      }
    })();
    await this.refreshInFlight;
  }

  /**
   * Single-pass coalesced discovery of both projects and sessions (eliminates duplicate disk reads
   * and atomically swaps caches so concurrent readers never observe empty caches).
   */
  private scanAll(): Promise<{ projects: Project[]; sessions: Session[] }> {
    if (this.scanInFlight) {
      return this.scanInFlight;
    }
    const run = this.doScanAll();
    this.scanInFlight = run;
    void run.finally(() => {
      if (this.scanInFlight === run) {
        this.scanInFlight = null;
      }
    });
    return run;
  }

  private async doScanAll(): Promise<{ projects: Project[]; sessions: Session[] }> {
    try {
      const entries = await readdir(this.claudeDir, { withFileTypes: true });
      const projects: Project[] = [];
      const allSessions: Session[] = [];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const validProjectId = validateProjectId(entry.name);
        if (!validProjectId) continue;

        const sessions = await this.getSessionsForProject(validProjectId);
        if (sessions.length === 0) continue;

        const decodedPath = this.decodeProjectPath(validProjectId);
        projects.push({
          id: validProjectId,
          path: decodedPath,
          name: basename(decodedPath) || decodedPath,
          sessionCount: sessions.length,
          lastActivity: sessions[0]?.updatedAt || new Date().toISOString(),
        });
        allSessions.push(...sessions);
      }

      projects.sort(
        (a, b) => new Date(b.lastActivity).getTime() - new Date(a.lastActivity).getTime()
      );
      allSessions.sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
      );

      // Atomic reference swap (never clears caches in-place during async I/O)
      const nextProjects = new Map<string, Project>();
      for (const p of projects) nextProjects.set(p.id, p);
      const nextSessions = new Map<string, Session>();
      for (const s of allSessions) nextSessions.set(s.id, s);

      this.projectsCache = nextProjects;
      this.sessionsCache = nextSessions;

      return { projects, sessions: allSessions };
    } catch {
      return { projects: [], sessions: [] };
    }
  }

  async discoverProjects(): Promise<Project[]> {
    const { projects } = await this.scanAll();
    return projects;
  }

  async getAllSessions(): Promise<Session[]> {
    const { sessions } = await this.scanAll();
    return sessions;
  }

  /**
   * Get all sessions for a specific validated projectId (contained inside claudeDir).
   */
  async getSessionsForProject(projectId: string): Promise<Session[]> {
    const validProjectId = validateProjectId(projectId);
    if (!validProjectId) {
      return [];
    }

    let projectPath: string;
    try {
      projectPath = await this.claudeDirJail.resolveContainedSubpath(
        this.claudeDir,
        validProjectId,
        'list-project-sessions'
      );
    } catch {
      return [];
    }

    const sessions: Session[] = [];
    try {
      const entries = await readdir(projectPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const sessionId = basename(entry.name, '.jsonl');
        if (!validateSessionId(sessionId)) continue;

        const filePath = await this.claudeDirJail.resolveContainedSubpath(
          projectPath,
          entry.name,
          'read-session-summary'
        );
        const session = await this.parseSessionFile(filePath, validProjectId, sessionId);
        if (session) {
          sessions.push(session);
        }
      }

      sessions.sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
      );
      return sessions;
    } catch {
      return [];
    }
  }

  private async readBoundedSessionFile(filePath: string): Promise<string | null> {
    const fileStats = await stat(filePath);
    if (!fileStats.isFile() || fileStats.size > LIMITS.MAX_SESSION_FILE_BYTES) {
      return null;
    }
    return readFile(filePath, 'utf-8');
  }

  private async parseSessionFile(
    filePath: string,
    projectId: string,
    sessionId: string
  ): Promise<Session | null> {
    try {
      const fileStats = await stat(filePath);
      if (!fileStats.isFile() || fileStats.size > LIMITS.MAX_SESSION_FILE_BYTES) {
        return null;
      }

      const content = await readFile(filePath, 'utf-8');
      const lines = content.split('\n');

      let entryCount = 0;
      let lastUserMessage = '';
      let lastTimestamp = '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        try {
          const parsed: unknown = JSON.parse(line);
          if (!isPlainObject(parsed)) continue;
          entryCount += 1;

          if (parsed.type === 'user' && isPlainObject(parsed.message)) {
            const text = extractTextFromContent(parsed.message.content);
            if (text) {
              lastUserMessage = text.slice(0, 100);
              if (typeof parsed.timestamp === 'string') {
                lastTimestamp = parsed.timestamp;
              }
            }
          }
        } catch {
          // Skip invalid JSONL line
        }
      }

      if (entryCount === 0) return null;

      const decodedPath = this.decodeProjectPath(projectId);
      return {
        id: sessionId,
        projectId,
        projectPath: decodedPath,
        projectName: basename(decodedPath) || decodedPath,
        lastMessage: lastUserMessage || '(empty session)',
        lastMessageTimestamp: lastTimestamp || fileStats.mtime.toISOString(),
        messageCount: entryCount,
        status: 'idle',
        createdAt: fileStats.birthtime.toISOString(),
        updatedAt: fileStats.mtime.toISOString(),
      };
    } catch {
      return null;
    }
  }

  /**
   * Read and parse messages for a validated (sessionId, projectId) strictly inside claudeDir.
   */
  async getSessionMessages(sessionId: string, projectId: string): Promise<ParsedMessage[]> {
    const validSessionId = validateSessionId(sessionId);
    const validProjectId = validateProjectId(projectId);
    if (!validSessionId || !validProjectId) {
      return [];
    }

    let filePath: string;
    try {
      filePath = await this.claudeDirJail.resolveContainedSubpath(
        this.claudeDir,
        join(validProjectId, `${validSessionId}.jsonl`),
        'read-session-messages'
      );
    } catch {
      return [];
    }

    const messages: ParsedMessage[] = [];
    try {
      const content = await this.readBoundedSessionFile(filePath);
      if (content === null) return [];

      const lines = content
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);

      const parsedEntries: Record<string, unknown>[] = [];
      const toolResults = new Map<string, { content: string; isError: boolean }>();

      // Pass 1: parse JSONL lines once and collect all tool_result blocks
      for (const line of lines) {
        try {
          const parsed: unknown = JSON.parse(line);
          if (!isPlainObject(parsed)) continue;
          parsedEntries.push(parsed);

          if (!isPlainObject(parsed.message) || !Array.isArray(parsed.message.content)) {
            continue;
          }

          for (const block of parsed.message.content) {
            if (
              isPlainObject(block) &&
              block.type === 'tool_result' &&
              typeof block.tool_use_id === 'string' &&
              block.tool_use_id.length > 0
            ) {
              toolResults.set(block.tool_use_id, {
                content: parseToolResultContent(block.content),
                isError: block.is_error === true,
              });
            }
          }
        } catch {
          // Skip invalid lines
        }
      }

      // Pass 2: assemble messages and attach tool results
      for (const entry of parsedEntries) {
        if (entry.type === 'file-history-snapshot' || entry.isMeta === true) {
          continue;
        }
        if (
          entry.type !== 'user' &&
          entry.type !== 'assistant' &&
          entry.type !== 'system'
        ) {
          continue;
        }
        if (!isPlainObject(entry.message)) {
          continue;
        }

        const role = entry.type;
        const blocks = entry.message.content;
        let textContent = '';
        let toolUses: ToolUse[] | undefined;

        if (typeof blocks === 'string') {
          textContent = blocks;
        } else if (Array.isArray(blocks)) {
          let hasToolResult = false;
          const foundToolUses: ToolUse[] = [];
          const foundTexts: string[] = [];

          for (const block of blocks) {
            if (!isPlainObject(block)) continue;
            if (block.type === 'tool_result') {
              hasToolResult = true;
            } else if (block.type === 'tool_use') {
              const id = typeof block.id === 'string' ? block.id : '';
              const name = typeof block.name === 'string' ? block.name : 'unknown';
              const input = isPlainObject(block.input) ? block.input : {};
              const result = toolResults.get(id);
              foundToolUses.push({
                id,
                name,
                input,
                ...(result !== undefined ? { result: result.content, isError: result.isError } : {}),
              });
            } else if (block.type === 'text' && typeof block.text === 'string') {
              foundTexts.push(block.text);
            }
          }

          if (hasToolResult && foundToolUses.length === 0 && foundTexts.length === 0) {
            continue;
          }

          if (foundToolUses.length > 0) {
            toolUses = foundToolUses;
          }
          textContent = foundTexts.join('\n');
        }

        if (!textContent && !toolUses?.length) {
          continue;
        }

        const rawTs = typeof entry.timestamp === 'string' ? new Date(entry.timestamp) : new Date(0);
        const timestamp = Number.isNaN(rawTs.getTime()) ? new Date(0) : rawTs;

        messages.push({
          id: typeof entry.uuid === 'string' && entry.uuid.length > 0 ? entry.uuid : randomUUID(),
          role,
          content: textContent,
          timestamp,
          ...(toolUses !== undefined ? { toolUses } : {}),
        });
      }

      return messages;
    } catch {
      return [];
    }
  }

  /**
   * Bounded, memoized path decoder for Claude Code's dash-encoded project directory names.
   * Caps segment count and probe steps to prevent exponential backtracking DoS.
   */
  private decodeProjectPath(hash: string): string {
    if (hash.startsWith('-')) {
      const naivePath = hash.replace(/-/g, '/');
      if (existsSync(naivePath)) {
        return naivePath;
      }

      const segments = naivePath.split('/').filter(Boolean);
      if (segments.length > LIMITS.MAX_PATH_DECODE_SEGMENTS) {
        return naivePath;
      }

      const state = { steps: 0 };
      const failedMemo = new Set<string>();
      const matched = this.findExistingPath('/', segments, 0, state, failedMemo);
      return matched ?? naivePath;
    }

    try {
      const decoded = Buffer.from(hash, 'base64').toString('utf-8');
      if (!decoded.includes('\0') && (decoded.startsWith('/') || decoded.includes(':\\'))) {
        return decoded;
      }
    } catch {
      // Not base64 encoded
    }

    return hash;
  }

  private findExistingPath(
    basePath: string,
    segments: readonly string[],
    startIdx: number,
    state: { steps: number },
    failedMemo: Set<string>
  ): string | null {
    if (startIdx >= segments.length) {
      return existsSync(basePath) ? basePath : null;
    }
    const memoKey = `${basePath}|${startIdx}`;
    if (failedMemo.has(memoKey)) {
      return null;
    }

    for (let end = startIdx + 1; end <= segments.length; end += 1) {
      state.steps += 1;
      if (state.steps > LIMITS.MAX_PATH_DECODE_STEPS) {
        return null;
      }

      const combined = segments.slice(startIdx, end).join('-');
      const testPath = join(basePath, combined);

      if (existsSync(testPath)) {
        if (end === segments.length) {
          return testPath;
        }
        const nested = this.findExistingPath(testPath, segments, end, state, failedMemo);
        if (nested) {
          return nested;
        }
      }
    }

    failedMemo.add(memoKey);
    return null;
  }

  getCachedSession(sessionId: string): Session | undefined {
    return this.sessionsCache.get(sessionId);
  }

  getCachedProject(projectId: string): Project | undefined {
    return this.projectsCache.get(projectId);
  }
}
