import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProcessManager } from '../src/process-manager.ts';

function createMockClaudeBinary(dir: string): string {
  const scriptPath = join(dir, 'mock-claude.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';

const args = process.argv.slice(2);
const sessionIdIdx = args.indexOf('--session-id');
const resumeIdx = args.indexOf('--resume');
const sessionId = sessionIdIdx >= 0 ? args[sessionIdIdx + 1] : (resumeIdx >= 0 ? args[resumeIdx + 1] : 'unknown');

process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\\n');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  try {
    const parsed = JSON.parse(line);
    const content = parsed?.message?.content ?? '';
    process.stdout.write(JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { text: 'echo:' + content } }
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'stream_event',
      event: { type: 'message_stop' }
    }) + '\\n');
  } catch {
    process.stdout.write('non-json-fallback\\n');
  }
});
rl.on('close', () => {
  process.exit(0);
});
`;
  writeFileSync(scriptPath, script, 'utf-8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('ProcessManager spawns mock CLI, streams deltas, sends stream-json stdin, and enforces maxConcurrentSessions', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'ccm-pm-char-'));
  try {
    const mockBin = createMockClaudeBinary(workDir);
    const pm = new ProcessManager({
      claudePath: mockBin,
      maxConcurrentSessions: 1,
    });

    const outputs: Array<{ sessionId: string; content: string; stream: boolean }> = [];
    pm.on('output', (ev: { sessionId: string; content: string; stream: boolean }) => {
      outputs.push(ev);
    });

    const ended = new Promise<{ sessionId: string }>((resolve) => {
      pm.once('session-ended', resolve);
    });

    const sessionId = await pm.startSession(workDir);
    assert.equal(pm.isRunning(sessionId), true);

    await assert.rejects(
      () => pm.startSession(workDir),
      /Maximum concurrent sessions/
    );

    pm.sendInput(sessionId, 'hello-world');

    // Wait briefly for echo + message_stop
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for stream output')), 4000);
      const check = () => {
        if (outputs.some((o) => o.content === 'echo:hello-world') && outputs.some((o) => o.stream === false)) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      check();
    });

    pm.stopSession(sessionId);
    const endEvt = await ended;
    assert.equal(endEvt.sessionId, sessionId);
    assert.equal(pm.isRunning(sessionId), false);
    await pm.cleanup();
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
