import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAUDE_PROJECTS_DIR,
  DEFAULT_QUICK_ACTIONS,
  DEFAULT_WEB_PORT,
  DEFAULT_WS_PORT,
  MODEL_PRICING,
  type ClientMessage,
  type ServerMessage,
} from '../index.ts';

test('shared constants match baseline protocol defaults', () => {
  assert.equal(CLAUDE_PROJECTS_DIR, '.claude/projects');
  assert.equal(DEFAULT_WS_PORT, 8080);
  assert.equal(DEFAULT_WEB_PORT, 3000);
  assert.ok(DEFAULT_QUICK_ACTIONS.length >= 6);
  assert.ok(MODEL_PRICING['claude-sonnet-4-20250514'].input > 0);
});

test('wire message union shapes serialize cleanly to JSON', () => {
  const clientMessages: ClientMessage[] = [
    { type: 'start', projectPath: '/workspace/demo' },
    { type: 'start', projectPath: '/workspace/demo', resume: 'sess-123' },
    { type: 'stop', sessionId: 'sess-123' },
    { type: 'input', sessionId: 'sess-123', content: 'hello' },
    { type: 'subscribe', sessionId: 'sess-123' },
    { type: 'unsubscribe', sessionId: 'sess-123' },
    { type: 'list-sessions' },
    { type: 'list-projects' },
    { type: 'get-session-messages', sessionId: 'sess-123' },
    { type: 'read-file', path: '/workspace/demo/README.md' },
    { type: 'write-file', path: '/workspace/demo/README.md', content: 'ok' },
    { type: 'list-files', path: '/workspace/demo' },
    { type: 'git-status', projectPath: '/workspace/demo' },
    { type: 'git-diff', projectPath: '/workspace/demo', file: 'README.md' },
  ];

  const serverMessages: ServerMessage[] = [
    { type: 'connected', version: '1.0.0' },
    { type: 'session-created', sessionId: 'sess-123', projectPath: '/workspace/demo' },
    { type: 'session-ended', sessionId: 'sess-123' },
    { type: 'output', sessionId: 'sess-123', content: 'hi', stream: true },
    { type: 'status', sessionId: 'sess-123', status: 'running' },
    { type: 'file-content', path: '/workspace/demo/a.ts', content: 'export {}' },
    { type: 'file-saved', path: '/workspace/demo/a.ts' },
    { type: 'error', message: 'boom', code: 'ERR' },
  ];

  assert.equal(clientMessages.length, 14);
  assert.equal(serverMessages.length, 8);
  for (const msg of [...clientMessages, ...serverMessages]) {
    assert.deepEqual(JSON.parse(JSON.stringify(msg)), msg);
  }
});
