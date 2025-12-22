import { readFile, readdir, stat, access } from 'fs/promises';
import { join, basename, dirname } from 'path';
import { homedir } from 'os';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { watch } from 'chokidar';
import { glob } from 'glob';
import { existsSync } from 'fs';
import type {
  Session,
  Project,
  SessionEntry,
  ParsedMessage,
  ContentBlock,
  CLAUDE_PROJECTS_DIR,
} from '@claude-code-mobile/shared';

export class SessionManager extends EventEmitter {
  private claudeDir: string;
  private watcher: ReturnType<typeof watch> | null = null;
  private sessionsCache: Map<string, Session> = new Map();
  private projectsCache: Map<string, Project> = new Map();

  constructor(claudeDir?: string) {
    super();
    this.claudeDir = claudeDir || join(homedir(), '.claude', 'projects');
  }

  /**
   * Start watching for changes in the Claude projects directory
   */
  startWatching(): void {
    if (this.watcher) return;

    this.watcher = watch(this.claudeDir, {
      persistent: true,
      ignoreInitial: true,
      depth: 2,
    });

    this.watcher
      .on('add', (path) => this.handleFileChange('add', path))
      .on('change', (path) => this.handleFileChange('change', path))
      .on('unlink', (path) => this.handleFileChange('unlink', path));

    console.log(`[SessionManager] Watching ${this.claudeDir}`);
  }

  /**
   * Stop watching for changes
   */
  stopWatching(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  private async handleFileChange(event: string, path: string): Promise<void> {
    if (!path.endsWith('.jsonl')) return;

    console.log(`[SessionManager] File ${event}: ${path}`);

    // Refresh caches and emit update event
    await this.refreshCaches();
    this.emit('sessions-updated', Array.from(this.sessionsCache.values()));
  }

  /**
   * Discover all projects in the Claude directory
   */
  async discoverProjects(): Promise<Project[]> {
    try {
      const entries = await readdir(this.claudeDir, { withFileTypes: true });
      const projects: Project[] = [];

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const projectPath = join(this.claudeDir, entry.name);
        const sessions = await this.getSessionsForProject(entry.name);

        if (sessions.length === 0) continue;

        // Decode project path from hash (if possible)
        const decodedPath = this.decodeProjectPath(entry.name);

        projects.push({
          id: entry.name,
          path: decodedPath,
          name: basename(decodedPath),
          sessionCount: sessions.length,
          lastActivity: sessions[0]?.updatedAt || new Date().toISOString(),
        });
      }

      // Sort by last activity
      projects.sort((a, b) =>
        new Date(b.lastActivity).getTime() - new Date(a.lastActivity).getTime()
      );

      // Update cache
      this.projectsCache.clear();
      projects.forEach(p => this.projectsCache.set(p.id, p));

      return projects;
    } catch (error) {
      console.error('[SessionManager] Error discovering projects:', error);
      return [];
    }
  }

  /**
   * Get all sessions for a specific project
   */
  async getSessionsForProject(projectId: string): Promise<Session[]> {
    const projectPath = join(this.claudeDir, projectId);
    const sessions: Session[] = [];

    try {
      const files = await glob('*.jsonl', { cwd: projectPath });

      for (const file of files) {
        const filePath = join(projectPath, file);
        const session = await this.parseSessionFile(filePath, projectId);
        if (session) {
          sessions.push(session);
        }
      }

      // Sort by last update
      sessions.sort((a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
      );

      return sessions;
    } catch (error) {
      console.error(`[SessionManager] Error getting sessions for ${projectId}:`, error);
      return [];
    }
  }

  /**
   * Get all sessions across all projects
   */
  async getAllSessions(): Promise<Session[]> {
    const projects = await this.discoverProjects();
    const allSessions: Session[] = [];

    for (const project of projects) {
      const sessions = await this.getSessionsForProject(project.id);
      allSessions.push(...sessions);
    }

    // Sort by last update
    allSessions.sort((a, b) =>
      new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );

    // Update cache
    this.sessionsCache.clear();
    allSessions.forEach(s => this.sessionsCache.set(s.id, s));

    return allSessions;
  }

  /**
   * Parse a JSONL session file
   */
  private async parseSessionFile(filePath: string, projectId: string): Promise<Session | null> {
    try {
      const content = await readFile(filePath, 'utf-8');
      const lines = content.trim().split('\n').filter(line => line.trim());

      if (lines.length === 0) return null;

      const entries: SessionEntry[] = [];
      let lastUserMessage = '';
      let lastTimestamp = '';

      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as SessionEntry;
          entries.push(entry);

          if (entry.type === 'user' && entry.message?.content) {
            const content = typeof entry.message.content === 'string'
              ? entry.message.content
              : this.extractTextFromBlocks(entry.message.content as ContentBlock[]);
            if (content) {
              lastUserMessage = content.slice(0, 100);
              lastTimestamp = entry.timestamp;
            }
          }
        } catch {
          // Skip invalid lines
        }
      }

      const fileStats = await stat(filePath);
      const sessionId = basename(filePath, '.jsonl');
      const decodedPath = this.decodeProjectPath(projectId);

      return {
        id: sessionId,
        projectId,
        projectPath: decodedPath,
        projectName: basename(decodedPath),
        lastMessage: lastUserMessage || '(empty session)',
        lastMessageTimestamp: lastTimestamp || fileStats.mtime.toISOString(),
        messageCount: entries.length,
        status: 'idle',
        createdAt: fileStats.birthtime.toISOString(),
        updatedAt: fileStats.mtime.toISOString(),
      };
    } catch (error) {
      console.error(`[SessionManager] Error parsing ${filePath}:`, error);
      return null;
    }
  }

  /**
   * Get messages from a session
   */
  async getSessionMessages(sessionId: string, projectId: string): Promise<ParsedMessage[]> {
    const filePath = join(this.claudeDir, projectId, `${sessionId}.jsonl`);
    const messages: ParsedMessage[] = [];

    try {
      const content = await readFile(filePath, 'utf-8');
      const lines = content.trim().split('\n').filter(line => line.trim());

      // First pass: collect all tool results keyed by tool_use_id
      const toolResults = new Map<string, { content: string; isError: boolean }>();

      for (const line of lines) {
        try {
          const entry = JSON.parse(line);
          if (!entry.message?.content || !Array.isArray(entry.message.content)) continue;

          for (const block of entry.message.content) {
            if (block.type === 'tool_result' && block.tool_use_id) {
              // Extract the result content
              let resultContent = '';
              if (typeof block.content === 'string') {
                resultContent = block.content;
              } else if (Array.isArray(block.content)) {
                // Content can be an array of text blocks
                resultContent = block.content
                  .filter((c: ContentBlock) => c.type === 'text')
                  .map((c: ContentBlock) => c.text || '')
                  .join('\n');
              }
              toolResults.set(block.tool_use_id, {
                content: resultContent,
                isError: block.is_error === true,
              });
            }
          }
        } catch {
          // Skip invalid lines
        }
      }

      // Second pass: build messages with tool results attached
      for (const line of lines) {
        try {
          const entry = JSON.parse(line);

          // Skip metadata entries
          if (entry.type === 'file-history-snapshot' || !entry.message) {
            continue;
          }

          // Skip meta/init messages
          if (entry.isMeta) {
            continue;
          }

          const blocks = entry.message?.content;
          const role: 'user' | 'assistant' = entry.type as 'user' | 'assistant';
          let textContent = '';
          let toolUses: { id: string; name: string; input: Record<string, unknown>; result?: string; isError?: boolean }[] | undefined;

          if (typeof blocks === 'string') {
            // Simple text content
            textContent = blocks;
          } else if (Array.isArray(blocks)) {
            const toolResultBlocks = blocks.filter((b: ContentBlock) => b.type === 'tool_result');
            const toolUseBlocks = blocks.filter((b: ContentBlock) => b.type === 'tool_use');
            const textBlocks = blocks.filter((b: ContentBlock) => b.type === 'text');

            // Skip entries that are pure tool results (they'll be attached to tool_use messages)
            if (toolResultBlocks.length > 0 && toolUseBlocks.length === 0 && textBlocks.length === 0) {
              continue;
            }

            if (toolUseBlocks.length > 0) {
              // Assistant using tools - attach results from our map
              toolUses = toolUseBlocks.map((b: ContentBlock) => {
                const result = toolResults.get(b.id || '');
                return {
                  id: b.id || '',
                  name: b.name || 'unknown',
                  input: b.input || {},
                  result: result?.content,
                  isError: result?.isError,
                };
              });
            }

            // Get any accompanying text
            textContent = textBlocks.map((b: ContentBlock) => b.text || '').join('\n');
          }

          // Skip messages with no content and no tool uses
          if (!textContent && !toolUses?.length) {
            continue;
          }

          messages.push({
            id: entry.uuid || randomUUID(),
            role,
            content: textContent,
            timestamp: new Date(entry.timestamp),
            toolUses,
          });
        } catch {
          // Skip invalid lines
        }
      }

      return messages;
    } catch (error) {
      console.error(`[SessionManager] Error reading session ${sessionId}:`, error);
      return [];
    }
  }

  /**
   * Extract text content from content blocks (kept for backward compatibility)
   */
  private extractTextFromBlocks(blocks: ContentBlock[]): string {
    if (!Array.isArray(blocks)) return '';

    return blocks
      .filter(b => b.type === 'text' && b.text)
      .map(b => b.text)
      .join('\n');
  }

  /**
   * Try to decode project path from hash
   * Claude Code uses path encoding where slashes become dashes
   * e.g., "-root" -> "/root", "-home-user-projects" -> "/home/user/projects"
   *
   * The tricky part: folder names may contain dashes too!
   * "-root-my-project" could be "/root/my/project" or "/root/my-project"
   * We use a greedy approach: start with all slashes, then try combining segments
   * until we find a path that exists.
   */
  private decodeProjectPath(hash: string): string {
    // Claude Code encodes paths by replacing / with -
    if (hash.startsWith('-')) {
      // First, try the naive decode (all dashes to slashes)
      const naivePath = hash.replace(/-/g, '/');

      // If it exists, use it
      if (existsSync(naivePath)) {
        return naivePath;
      }

      // Otherwise, try to find a path that exists by combining segments
      // Split into segments (skip the first empty one from leading /)
      const segments = naivePath.split('/').filter(Boolean);

      // Try combining segments with dashes
      const path = this.findExistingPath('/', segments);
      if (path) {
        return path;
      }

      // Fallback to naive decode
      return naivePath;
    }

    // Try base64 as fallback (older versions might use this)
    try {
      const decoded = Buffer.from(hash, 'base64').toString('utf-8');
      if (decoded.startsWith('/') || decoded.includes(':\\')) {
        return decoded;
      }
    } catch {
      // Not base64 encoded
    }

    // Return hash as-is if we can't decode
    return hash;
  }

  /**
   * Recursively try to find a valid path by combining segments
   * This handles paths with dashes in folder names
   */
  private findExistingPath(basePath: string, remainingSegments: string[]): string | null {
    if (remainingSegments.length === 0) {
      return existsSync(basePath) ? basePath : null;
    }

    // Try progressively longer combinations of segments joined with dashes
    for (let i = 1; i <= remainingSegments.length; i++) {
      const combined = remainingSegments.slice(0, i).join('-');
      const testPath = join(basePath, combined);

      if (existsSync(testPath)) {
        if (i === remainingSegments.length) {
          // Used all segments
          return testPath;
        }
        // Recurse with remaining segments
        const result = this.findExistingPath(testPath, remainingSegments.slice(i));
        if (result) {
          return result;
        }
      }
    }

    return null;
  }

  /**
   * Refresh all caches
   */
  private async refreshCaches(): Promise<void> {
    await this.getAllSessions();
  }

  /**
   * Get cached session by ID
   */
  getCachedSession(sessionId: string): Session | undefined {
    return this.sessionsCache.get(sessionId);
  }

  /**
   * Get cached project by ID
   */
  getCachedProject(projectId: string): Project | undefined {
    return this.projectsCache.get(projectId);
  }
}
