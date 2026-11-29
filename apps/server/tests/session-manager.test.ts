import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '../src/session-manager.ts';

test('SessionManager discovers sessions and links tool_use with tool_result in two passes', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'ccm-sm-char-'));
  try {
    const projectHash = '-tmp';
    const projectDir = join(rootDir, projectHash);
    mkdirSync(projectDir, { recursive: true });

    const lines = [
      JSON.stringify({ type: 'file-history-snapshot', timestamp: '2026-01-01T00:00:00Z' }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-1',
        timestamp: '2026-01-01T00:00:01Z',
        message: { role: 'user', content: 'Read README' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-1',
        timestamp: '2026-01-01T00:00:02Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking file' },
            { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file: 'README.md' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'tr-1',
        timestamp: '2026-01-01T00:00:03Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tool-1', content: 'README body', is_error: false },
          ],
        },
      }),
    ];

    writeFileSync(join(projectDir, 'sess-alpha.jsonl'), lines.join('\n') + '\n', 'utf-8');

    const sm = new SessionManager(rootDir);
    const sessions = await sm.getAllSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, 'sess-alpha');
    assert.equal(sessions[0].projectPath, '/tmp');
    assert.equal(sessions[0].lastMessage, 'Read README');

    const messages = await sm.getSessionMessages('sess-alpha', projectHash);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].content, 'Read README');
    assert.equal(messages[1].role, 'assistant');
    assert.equal(messages[1].content, 'Checking file');
    assert.equal(messages[1].toolUses?.length, 1);
    assert.equal(messages[1].toolUses?.[0].name, 'Read');
    assert.equal(messages[1].toolUses?.[0].result, 'README body');
    assert.equal(messages[1].toolUses?.[0].isError, false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
