import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { stat } from 'node:fs/promises';
import {
  LIMITS,
  isPlainObject,
  isProcessTerminal,
  processAcceptsInput,
  processHoldsChild,
  processStateToSessionStatus,
  transitionProcess,
  validateSessionId,
  type ProcessLifecycleState,
  type SessionStatus,
} from '@claude-code-mobile/shared';
import type { PathJail } from './primitives/path-jail.js';
import {
  BoundedLineBuffer,
  buildClaudeArgs,
  buildSanitizedChildEnv,
  destroyChildStdio,
  killProcessTree,
} from './primitives/subprocess.js';

export interface ClaudeSession {
  readonly id: string;
  readonly generation: number;
  readonly projectPath: string;
  readonly process: ChildProcess;
  lifecycleState: ProcessLifecycleState;
  status: SessionStatus;
  readonly createdAt: Date;
  lastActivity: Date;
  sigtermTimer?: ReturnType<typeof setTimeout>;
  sigkillTimer?: ReturnType<typeof setTimeout>;
  finalized: boolean;
  readonly exitPromise: Promise<void>;
  readonly resolveExit: () => void;
}

export interface ProcessManagerOptions {
  claudePath?: string;
  maxConcurrentSessions?: number;
  pathJail?: PathJail;
  stopGraceMs?: number;
  sigkillGraceMs?: number;
  cleanupSigkillMs?: number;
  maxStdoutLineBytes?: number;
  maxStderrLineBytes?: number;
}

function extractTextContentFromUnknown(content: unknown): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (
        isPlainObject(block) &&
        block.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.length > 0
      ) {
        parts.push(block.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractMessageContent(event: Record<string, unknown>): string {
  if (isPlainObject(event.message) && event.message.content !== undefined) {
    return extractTextContentFromUnknown(event.message.content);
  }
  return extractTextContentFromUnknown(event.content);
}

export class ProcessManager extends EventEmitter {
  private readonly sessions = new Map<string, ClaudeSession>();
  private readonly inFlightStarts = new Map<string, Promise<string>>();
  private readonly claudePath: string;
  private readonly maxConcurrentSessions: number;
  private readonly pathJail?: PathJail;
  private readonly stopGraceMs: number;
  private readonly sigkillGraceMs: number;
  private readonly cleanupSigkillMs: number;
  private readonly maxStdoutLineBytes: number;
  private readonly maxStderrLineBytes: number;
  private nextGeneration = 0;
  private reservedSlots = 0;
  private shuttingDown = false;

  constructor(options: ProcessManagerOptions = {}) {
    super();
    this.claudePath = options.claudePath || 'claude';
    const requestedMax = options.maxConcurrentSessions ?? LIMITS.DEFAULT_MAX_CONCURRENT_SESSIONS;
    this.maxConcurrentSessions = Math.max(
      1,
      Math.min(LIMITS.MAX_CONCURRENT_SESSIONS_HARD_CAP, Math.floor(requestedMax))
    );
    this.pathJail = options.pathJail;
    this.stopGraceMs = Math.max(0, options.stopGraceMs ?? 2000);
    this.sigkillGraceMs = Math.max(this.stopGraceMs + 50, options.sigkillGraceMs ?? 4500);
    this.cleanupSigkillMs = Math.max(50, options.cleanupSigkillMs ?? 1500);
    this.maxStdoutLineBytes = options.maxStdoutLineBytes ?? LIMITS.MAX_STDOUT_LINE_BUFFER_BYTES;
    this.maxStderrLineBytes = options.maxStderrLineBytes ?? LIMITS.MAX_STDERR_LINE_BUFFER_BYTES;
  }

  private clearSessionTimers(session: ClaudeSession): void {
    if (session.sigtermTimer) {
      clearTimeout(session.sigtermTimer);
      session.sigtermTimer = undefined;
    }
    if (session.sigkillTimer) {
      clearTimeout(session.sigkillTimer);
      session.sigkillTimer = undefined;
    }
  }

  private setLifecycleState(session: ClaudeSession, next: ProcessLifecycleState): void {
    session.lifecycleState = next;
    session.status = processStateToSessionStatus(next);
  }

  private finalizeSession(
    session: ClaudeSession,
    event: 'exit_ok' | 'exit_err' | 'spawn_err',
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    if (session.finalized) return;
    session.finalized = true;
    this.clearSessionTimers(session);

    const next = transitionProcess(session.lifecycleState, event);
    if (next) {
      this.setLifecycleState(session, next);
    }

    // Only delete map slot if this exact generation still owns it
    const current = this.sessions.get(session.id);
    if (current?.generation === session.generation) {
      this.sessions.delete(session.id);
    }

    session.resolveExit();
    this.emit('session-ended', { sessionId: session.id, code, signal });
  }

  private countActiveChildProcesses(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (processHoldsChild(s.lifecycleState)) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Ensure a session is running (single-flight: joins an active or starting session,
   * never spawns duplicate concurrent processes for the same sessionId).
   */
  async ensureSessionRunning(projectPath: string, sessionId: string): Promise<string> {
    const validId = validateSessionId(sessionId);
    if (!validId) {
      throw new Error('Invalid sessionId');
    }

    while (true) {
      if (this.shuttingDown) {
        throw new Error('ProcessManager is shutting down');
      }

      const inFlight = this.inFlightStarts.get(validId);
      if (inFlight) {
        return inFlight;
      }

      const existing = this.sessions.get(validId);
      if (existing && (existing.lifecycleState === 'running' || existing.lifecycleState === 'starting')) {
        return validId;
      }
      if (existing && existing.lifecycleState === 'interrupting') {
        await existing.exitPromise;
        continue;
      }

      return this.startSession(projectPath, validId);
    }
  }

  /**
   * Start a new Claude Code session using stream-json mode.
   */
  async startSession(projectPath: string, resumeSessionId?: string): Promise<string> {
    if (this.shuttingDown) {
      throw new Error('ProcessManager is shutting down');
    }

    if (resumeSessionId !== undefined && !validateSessionId(resumeSessionId)) {
      throw new Error('Invalid resume sessionId');
    }

    const sessionId = resumeSessionId || randomUUID();

    // Join any concurrent start for the same sessionId
    const existingStart = this.inFlightStarts.get(sessionId);
    if (existingStart) {
      return existingStart;
    }

    const startPromise = this.doStartSession(projectPath, sessionId, resumeSessionId);
    this.inFlightStarts.set(sessionId, startPromise);
    try {
      return await startPromise;
    } finally {
      if (this.inFlightStarts.get(sessionId) === startPromise) {
        this.inFlightStarts.delete(sessionId);
      }
    }
  }

  private async doStartSession(
    rawProjectPath: string,
    sessionId: string,
    resumeSessionId?: string
  ): Promise<string> {
    if (this.shuttingDown) {
      throw new Error('ProcessManager is shutting down');
    }

    // Wait for any interrupting previous generation to finish exiting before reusing sessionId
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (existing.lifecycleState === 'interrupting') {
        await existing.exitPromise;
      } else if (processHoldsChild(existing.lifecycleState)) {
        throw new Error(`Session ${sessionId} is already active`);
      }
    }

    if (this.shuttingDown) {
      throw new Error('ProcessManager is shutting down');
    }

    // Re-check session map after any exitPromise await
    const afterWait = this.sessions.get(sessionId);
    if (afterWait && processHoldsChild(afterWait.lifecycleState)) {
      throw new Error(`Session ${sessionId} is already active`);
    }

    // Reserve concurrency slot synchronously BEFORE any async filesystem awaits
    if (this.countActiveChildProcesses() + this.reservedSlots >= this.maxConcurrentSessions) {
      throw new Error(`Maximum concurrent sessions (${this.maxConcurrentSessions}) reached`);
    }
    this.reservedSlots += 1;
    let slotReserved = true;

    try {
      // Validate project directory (against pathJail when configured)
      let resolvedProjectPath = rawProjectPath;
      if (this.pathJail) {
        resolvedProjectPath = await this.pathJail.resolveExistingPath(rawProjectPath, 'start');
      }
      if (this.shuttingDown) {
        throw new Error('ProcessManager is shutting down');
      }

      const dirInfo = await stat(resolvedProjectPath);
      if (!dirInfo.isDirectory()) {
        throw new Error('Project path must be an existing directory');
      }
      if (this.shuttingDown) {
        throw new Error('ProcessManager is shutting down');
      }

      // Validate argv strictly (prevents flag injection)
      const args = buildClaudeArgs(sessionId, resumeSessionId);

      // Transition idle -> starting
      const startingState = transitionProcess('idle', 'spawn');
      if (!startingState) {
        throw new Error('Invalid process lifecycle transition on spawn');
      }

      const generation = ++this.nextGeneration;
      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });

      const childProc = spawn(this.claudePath, args, {
        cwd: resolvedProjectPath,
        env: buildSanitizedChildEnv(process.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
      });

      const session: ClaudeSession = {
        id: sessionId,
        generation,
        projectPath: resolvedProjectPath,
        process: childProc,
        lifecycleState: startingState,
        status: processStateToSessionStatus(startingState),
        createdAt: new Date(),
        lastActivity: new Date(),
        finalized: false,
        exitPromise,
        resolveExit,
      };

      // Atomically transfer slot from reservedSlots to sessions map
      this.sessions.set(sessionId, session);
      this.reservedSlots -= 1;
      slotReserved = false;

      // Prevent unhandled EPIPE on stdin write races
      childProc.stdin?.on('error', () => {
        // Child closed stdin concurrently; close handler will finalize lifecycle
      });

      // Transition starting -> running once child process is spawned (has PID) or on 'spawn' event
      const promoteToRunning = () => {
        if (session.lifecycleState === 'starting') {
          const next = transitionProcess(session.lifecycleState, 'spawn_ok');
          if (next) {
            this.setLifecycleState(session, next);
          }
        }
      };
      if (childProc.pid !== undefined) {
        promoteToRunning();
      } else {
        childProc.once('spawn', promoteToRunning);
      }

      const stdoutBuffer = new BoundedLineBuffer(this.maxStdoutLineBytes);
      const stderrBuffer = new BoundedLineBuffer(this.maxStderrLineBytes);

      childProc.stdout?.on('data', (data: Buffer) => {
        if (session.finalized) return;
        promoteToRunning();
        session.lastActivity = new Date();

        const lines = stdoutBuffer.push(data);
        for (const line of lines) {
          if (!line.trim()) continue;
          this.handleRawStdoutLine(sessionId, line, true);
        }
      });

      childProc.stderr?.on('data', (data: Buffer) => {
        if (session.finalized) return;
        session.lastActivity = new Date();
        const lines = stderrBuffer.push(data);
        for (const line of lines) {
          if (line.trim()) {
            console.log(`[ProcessManager] stderr (${sessionId}): ${line.slice(0, 200)}`);
          }
        }
      });

      childProc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        const remaining = stdoutBuffer.flush();
        if (remaining) {
          this.handleRawStdoutLine(sessionId, remaining, false);
        }
        stderrBuffer.flush();

        const exitEvent = code === 0 ? 'exit_ok' : 'exit_err';
        this.finalizeSession(session, exitEvent, code, signal);
      });

      childProc.on('error', (error: Error) => {
        console.error(`[ProcessManager] Session ${sessionId} error:`, error.message);
        this.emit('error', { sessionId, error: error.message });
        this.finalizeSession(session, 'spawn_err', null, null);
      });

      this.emit('session-created', { sessionId, projectPath: resolvedProjectPath });
      return sessionId;
    } finally {
      if (slotReserved) {
        this.reservedSlots -= 1;
      }
    }
  }

  private handleRawStdoutLine(sessionId: string, line: string, streamFallback: boolean): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emit('output', {
        sessionId,
        content: line,
        stream: streamFallback,
      });
      return;
    }

    if (!isPlainObject(parsed) || typeof parsed.type !== 'string') {
      return;
    }
    this.handleClaudeEvent(sessionId, parsed);
  }

  private handleClaudeEvent(sessionId: string, event: Record<string, unknown>): void {
    switch (event.type) {
      case 'system':
        break;

      case 'assistant': {
        const content = extractMessageContent(event);
        if (content) {
          this.emit('output', { sessionId, content, stream: true });
        }
        break;
      }

      case 'result': {
        const resultContent = extractMessageContent(event);
        if (resultContent) {
          this.emit('output', { sessionId, content: resultContent, stream: false });
        }
        break;
      }

      case 'stream_event': {
        if (!isPlainObject(event.event)) return;
        const evt = event.event;
        const evtType = evt.type;
        if (evtType === 'content_block_delta' && isPlainObject(evt.delta) && typeof evt.delta.text === 'string' && evt.delta.text.length > 0) {
          this.emit('output', { sessionId, content: evt.delta.text, stream: true });
        } else if (
          evtType === 'content_block_start' &&
          isPlainObject(evt.content_block) &&
          typeof evt.content_block.text === 'string' &&
          evt.content_block.text.length > 0
        ) {
          this.emit('output', { sessionId, content: evt.content_block.text, stream: true });
        } else if (evtType === 'message_stop') {
          this.emit('output', { sessionId, content: '', stream: false });
        }
        break;
      }

      default:
        break;
    }
  }

  /**
   * Send user prompt input to a running session (stream-json stdin).
   */
  sendInput(sessionId: string, content: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    if (!processAcceptsInput(session.lifecycleState)) {
      throw new Error(
        `Session ${sessionId} is not accepting input (state: ${session.lifecycleState})`
      );
    }

    if (!session.process.stdin?.writable) {
      throw new Error(`Session ${sessionId} stdin is not writable`);
    }

    const message = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content,
      },
    });

    session.process.stdin.write(message + '\n');
    session.lastActivity = new Date();
  }

  /**
   * Gracefully interrupt and terminate a session with tracked, generation-guarded
   * SIGTERM -> SIGKILL escalation.
   */
  stopSession(sessionId: string, immediateSigterm = false): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }

    if (isProcessTerminal(session.lifecycleState)) {
      return;
    }

    const alreadyInterrupting = session.lifecycleState === 'interrupting';
    if (!alreadyInterrupting) {
      const next = transitionProcess(session.lifecycleState, 'interrupt');
      if (!next) {
        return;
      }
      this.setLifecycleState(session, next);
    }

    // Close stdin cleanly first
    if (session.process.stdin?.writable) {
      session.process.stdin.end();
    }

    const expectedGen = session.generation;
    const sendSigterm = () => {
      const current = this.sessions.get(sessionId);
      if (
        !current ||
        current.generation !== expectedGen ||
        current.finalized ||
        current.lifecycleState !== 'interrupting'
      ) {
        return;
      }
      killProcessTree(current.process, 'SIGTERM');
    };

    const sendSigkill = () => {
      const current = this.sessions.get(sessionId);
      if (
        !current ||
        current.generation !== expectedGen ||
        current.finalized ||
        current.lifecycleState !== 'interrupting'
      ) {
        return;
      }
      const escalated = transitionProcess(current.lifecycleState, 'sigkill');
      if (escalated) {
        this.setLifecycleState(current, escalated);
      }
      killProcessTree(current.process, 'SIGKILL');
      destroyChildStdio(current.process);
    };

    this.clearSessionTimers(session);

    if (immediateSigterm) {
      sendSigterm();
      session.sigkillTimer = setTimeout(sendSigkill, this.cleanupSigkillMs);
      session.sigkillTimer.unref();
    } else {
      session.sigtermTimer = setTimeout(sendSigterm, this.stopGraceMs);
      session.sigtermTimer.unref();
      session.sigkillTimer = setTimeout(sendSigkill, this.sigkillGraceMs);
      session.sigkillTimer.unref();
    }
  }

  getSession(sessionId: string): ClaudeSession | undefined {
    return this.sessions.get(sessionId);
  }

  getActiveSessions(): ClaudeSession[] {
    return Array.from(this.sessions.values());
  }

  isRunning(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return session !== undefined && processAcceptsInput(session.lifecycleState);
  }

  /**
   * Terminate all active child processes (and their process groups) immediately with
   * SIGTERM -> SIGKILL escalation, await any in-flight starts, and await reap before
   * resolving (zero orphans, zero leaked grandchildren, zero leaked timers).
   */
  async cleanup(): Promise<void> {
    this.shuttingDown = true;

    while (this.inFlightStarts.size > 0 || this.sessions.size > 0) {
      if (this.inFlightStarts.size > 0) {
        await Promise.allSettled(Array.from(this.inFlightStarts.values()));
      }

      const active = Array.from(this.sessions.values());
      if (active.length === 0) {
        if (this.inFlightStarts.size === 0) {
          break;
        }
        continue;
      }

      const waitPromises = active.map((session) => {
        if (!session.finalized) {
          this.stopSession(session.id, true);
        }
        return new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(fallbackTimer);
            resolve();
          };
          const fallbackTimer = setTimeout(() => {
            killProcessTree(session.process, 'SIGKILL');
            destroyChildStdio(session.process);
            finish();
          }, this.cleanupSigkillMs + 1000);
          fallbackTimer.unref();

          void session.exitPromise.then(finish);
        });
      });

      await Promise.all(waitPromises);
      for (const session of active) {
        this.clearSessionTimers(session);
        if (this.sessions.get(session.id)?.generation === session.generation) {
          this.sessions.delete(session.id);
        }
      }
    }

    for (const session of this.sessions.values()) {
      this.clearSessionTimers(session);
    }
    this.sessions.clear();
  }
}
