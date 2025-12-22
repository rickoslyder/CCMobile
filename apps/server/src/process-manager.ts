import { spawn, ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import type { SessionStatus } from '@claude-code-mobile/shared';

export interface ClaudeSession {
  id: string;
  projectPath: string;
  process: ChildProcess;
  status: SessionStatus;
  createdAt: Date;
  lastActivity: Date;
}

export interface ProcessManagerOptions {
  claudePath?: string;
  maxConcurrentSessions?: number;
}

// Claude CLI stream-json event types
interface ClaudeEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: {
    role?: string;
    content?: string | Array<{ type: string; text?: string }>;
  };
  content?: string | Array<{ type: string; text?: string }>;
  uuid?: string;
  // stream_event specific fields
  event?: {
    type: string;
    content_block?: {
      type: string;
      text?: string;
    };
    delta?: {
      type: string;
      text?: string;
    };
  };
}

export class ProcessManager extends EventEmitter {
  private sessions: Map<string, ClaudeSession> = new Map();
  private claudePath: string;
  private maxConcurrentSessions: number;

  constructor(options: ProcessManagerOptions = {}) {
    super();
    this.claudePath = options.claudePath || 'claude';
    this.maxConcurrentSessions = options.maxConcurrentSessions || 5;
  }

  /**
   * Start a new Claude Code session using stream-json mode
   */
  async startSession(projectPath: string, resumeSessionId?: string): Promise<string> {
    // Check concurrent session limit
    const runningSessions = Array.from(this.sessions.values()).filter(
      s => s.status === 'running'
    );

    if (runningSessions.length >= this.maxConcurrentSessions) {
      throw new Error(`Maximum concurrent sessions (${this.maxConcurrentSessions}) reached`);
    }

    const sessionId = resumeSessionId || randomUUID();

    // Build command arguments for stream-json mode
    const args: string[] = [
      '--print',
      '--verbose',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      // Pre-approve common tools to avoid permission prompts in headless mode
      // This is necessary because settings-based permissions don't work reliably in --print mode
      '--allowedTools',
      [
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
      ].join(','),
    ];

    if (resumeSessionId) {
      args.push('--resume', resumeSessionId);
    } else {
      args.push('--session-id', sessionId);
    }

    console.log(`[ProcessManager] Starting session ${sessionId} in ${projectPath}`);
    console.log(`[ProcessManager] Command: ${this.claudePath} ${args.join(' ')}`);

    // Spawn the Claude CLI process
    const childProc = spawn(this.claudePath, args, {
      cwd: projectPath,
      env: {
        ...globalThis.process.env,
        FORCE_COLOR: '0',
        TERM: 'dumb',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const session: ClaudeSession = {
      id: sessionId,
      projectPath,
      process: childProc,
      status: 'running',
      createdAt: new Date(),
      lastActivity: new Date(),
    };

    this.sessions.set(sessionId, session);

    // Buffer for handling partial JSON lines
    let stdoutBuffer = '';
    let stderrBuffer = '';

    // Handle stdout - parse JSON events
    childProc.stdout?.on('data', (data: Buffer) => {
      stdoutBuffer += data.toString();
      session.lastActivity = new Date();

      // Process complete JSON lines
      const lines = stdoutBuffer.split('\n');
      stdoutBuffer = lines.pop() || '';  // Keep incomplete line in buffer

      for (const line of lines) {
        if (!line.trim()) continue;

        try {
          const event = JSON.parse(line) as ClaudeEvent;
          this.handleClaudeEvent(sessionId, event);
        } catch (e) {
          // Not valid JSON, emit as raw text
          console.log(`[ProcessManager] Non-JSON output: ${line.slice(0, 100)}`);
          this.emit('output', {
            sessionId,
            content: line,
            stream: true,
          });
        }
      }
    });

    // Handle stderr
    childProc.stderr?.on('data', (data: Buffer) => {
      stderrBuffer += data.toString();
      session.lastActivity = new Date();

      const lines = stderrBuffer.split('\n');
      stderrBuffer = lines.pop() || '';

      for (const line of lines) {
        if (line.trim()) {
          console.log(`[ProcessManager] stderr: ${line}`);
        }
      }
    });

    // Handle process exit
    childProc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      console.log(`[ProcessManager] Session ${sessionId} exited (code: ${code}, signal: ${signal})`);

      // Flush remaining buffer
      if (stdoutBuffer.trim()) {
        try {
          const event = JSON.parse(stdoutBuffer) as ClaudeEvent;
          this.handleClaudeEvent(sessionId, event);
        } catch {
          this.emit('output', { sessionId, content: stdoutBuffer, stream: false });
        }
      }

      session.status = code === 0 ? 'idle' : 'error';
      this.emit('session-ended', { sessionId, code, signal });
      this.sessions.delete(sessionId);
    });

    // Handle process errors
    childProc.on('error', (error: Error) => {
      console.error(`[ProcessManager] Session ${sessionId} error:`, error);
      session.status = 'error';
      this.emit('error', { sessionId, error: error.message });
    });

    this.emit('session-created', { sessionId, projectPath });

    return sessionId;
  }

  /**
   * Handle events from Claude CLI stream-json output
   */
  private handleClaudeEvent(sessionId: string, event: ClaudeEvent): void {
    console.log(`[ProcessManager] Event: ${event.type}/${event.subtype || 'none'}`);

    switch (event.type) {
      case 'system':
        if (event.subtype === 'init') {
          console.log(`[ProcessManager] Session initialized: ${event.session_id}`);
        }
        break;

      case 'assistant':
        // Assistant message - extract text content
        const content = this.extractTextContent(event.message?.content || event.content);
        if (content) {
          this.emit('output', {
            sessionId,
            content,
            stream: true,
          });
        }
        break;

      case 'result':
        // Final result
        const resultContent = this.extractTextContent(event.message?.content || event.content);
        if (resultContent) {
          this.emit('output', {
            sessionId,
            content: resultContent,
            stream: false,
          });
        }
        break;

      case 'stream_event':
        // Handle streaming deltas from Claude API
        if (event.event) {
          const evt = event.event;
          // content_block_delta contains streaming text
          if (evt.type === 'content_block_delta' && evt.delta?.text) {
            this.emit('output', {
              sessionId,
              content: evt.delta.text,
              stream: true,
            });
          }
          // content_block_start may contain initial text
          else if (evt.type === 'content_block_start' && evt.content_block?.text) {
            this.emit('output', {
              sessionId,
              content: evt.content_block.text,
              stream: true,
            });
          }
          // message_stop indicates end of response
          else if (evt.type === 'message_stop') {
            this.emit('output', {
              sessionId,
              content: '',
              stream: false,
            });
          }
        }
        break;

      default:
        // Log but don't emit for unknown event types
        console.log(`[ProcessManager] Unhandled event type: ${event.type}`);
    }
  }

  /**
   * Extract text content from message content (handles string and array formats)
   */
  private extractTextContent(content: string | Array<{ type: string; text?: string }> | undefined): string {
    if (!content) return '';

    if (typeof content === 'string') {
      return content;
    }

    if (Array.isArray(content)) {
      return content
        .filter(block => block.type === 'text' && block.text)
        .map(block => block.text)
        .join('\n');
    }

    return '';
  }

  /**
   * Send input to a running session (using stream-json format)
   */
  sendInput(sessionId: string, content: string): void {
    const session = this.sessions.get(sessionId);

    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    if (session.status !== 'running') {
      throw new Error(`Session ${sessionId} is not running (status: ${session.status})`);
    }

    if (!session.process.stdin?.writable) {
      throw new Error(`Session ${sessionId} stdin is not writable`);
    }

    // Send as stream-json format
    const message = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: content,
      },
    });

    console.log(`[ProcessManager] Sending input to ${sessionId}: ${content.slice(0, 50)}...`);
    session.process.stdin.write(message + '\n');
    session.lastActivity = new Date();
  }

  /**
   * Stop a running session
   */
  stopSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);

    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    console.log(`[ProcessManager] Stopping session ${sessionId}`);

    // Try graceful shutdown first
    if (session.process.stdin?.writable) {
      session.process.stdin.end();
    }

    // Force kill after timeout
    setTimeout(() => {
      if (this.sessions.has(sessionId)) {
        session.process.kill('SIGTERM');
      }
    }, 5000);

    setTimeout(() => {
      if (this.sessions.has(sessionId)) {
        session.process.kill('SIGKILL');
      }
    }, 10000);

    session.status = 'stopped';
  }

  /**
   * Get session info
   */
  getSession(sessionId: string): ClaudeSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Get all active sessions
   */
  getActiveSessions(): ClaudeSession[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Check if a session is running
   */
  isRunning(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session?.status === 'running';
  }

  /**
   * Cleanup all sessions on shutdown
   */
  async cleanup(): Promise<void> {
    console.log('[ProcessManager] Cleaning up all sessions...');

    const promises = Array.from(this.sessions.keys()).map((sessionId) => {
      return new Promise<void>((resolve) => {
        const session = this.sessions.get(sessionId);
        if (!session) {
          resolve();
          return;
        }

        session.process.on('close', () => resolve());
        this.stopSession(sessionId);

        // Resolve after timeout anyway
        setTimeout(resolve, 5000);
      });
    });

    await Promise.all(promises);
    this.sessions.clear();
    console.log('[ProcessManager] Cleanup complete');
  }
}
