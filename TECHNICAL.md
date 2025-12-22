# Claude Code Mobile - Technical Documentation

This document provides detailed technical information about the implementation of Claude Code Mobile.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────────┐
│                           MOBILE CLIENT                                  │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │                    Next.js 15 PWA (Port 3001)                      │  │
│  │                                                                     │  │
│  │   page.tsx ──► useWebSocket ──► WebSocket Client ──► wss://        │  │
│  │       │                              │                              │  │
│  │       ▼                              ▼                              │  │
│  │   MessageList               Reconnect Logic                         │  │
│  │   ├─ MarkdownContent        Token Auth                              │  │
│  │   └─ ToolUseDisplay         Heartbeat                               │  │
│  └───────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
                                    │
                                    │ wss:// (via Traefik)
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                           SERVER (Port 8081)                             │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │                       WebSocket Server                              │  │
│  │                                                                     │  │
│  │   index.ts ──► SessionManager ──► JSONL Parser                     │  │
│  │       │              │                  │                           │  │
│  │       │              │                  ▼                           │  │
│  │       │              │         ~/.claude/projects/                  │  │
│  │       │              │         └─ <project-hash>/                   │  │
│  │       ▼              │            └─ <session-id>.jsonl             │  │
│  │  ProcessManager ─────┘                                              │  │
│  │       │                                                             │  │
│  │       ▼                                                             │  │
│  │   Claude CLI (stream-json mode)                                     │  │
│  │   claude --print --input-format stream-json --output-format ...    │  │
│  └───────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
```

## Claude CLI Integration

### Stream-JSON Mode

The server uses Claude CLI's stream-json mode for proper programmatic integration:

```bash
claude --print \
  --verbose \
  --input-format stream-json \
  --output-format stream-json \
  --include-partial-messages \
  --allowedTools "Read,Edit,Write,Glob,Grep,Bash(npm:*),..." \
  --session-id <uuid>
```

**Flags explained:**
- `--print` - Non-interactive mode, output to stdout
- `--input-format stream-json` - Accept JSON input via stdin
- `--output-format stream-json` - Output JSON events to stdout
- `--verbose` - Include additional event metadata
- `--include-partial-messages` - Stream partial content as it generates
- `--allowedTools` - Pre-approve tools to bypass permission prompts (see below)
- `--session-id <uuid>` - Use specific session ID (for new sessions)
- `--resume <uuid>` - Resume existing session (for continuation)

### Permission Bypass with --allowedTools

**Important:** Settings-based permissions (`~/.claude/settings.json`) don't work reliably in `--print` mode due to a known Claude CLI bug. The workaround is to use the `--allowedTools` CLI flag.

The server pre-approves these tools:

```typescript
const allowedTools = [
  // File operations
  'Read', 'Edit', 'Write', 'Glob', 'Grep', 'LS',

  // Bash commands (common patterns)
  'Bash(npm:*)', 'Bash(npx:*)', 'Bash(node:*)', 'Bash(git:*)',
  'Bash(cat:*)', 'Bash(ls:*)', 'Bash(find:*)', 'Bash(grep:*)',
  'Bash(mkdir:*)', 'Bash(cp:*)', 'Bash(mv:*)', 'Bash(rm:*)',
  'Bash(curl:*)', 'Bash(docker:*)', 'Bash(python:*)', ...

  // Web operations
  'WebFetch', 'WebSearch',

  // Other tools
  'LSP', 'Task', 'NotebookEdit',

  // MCP tools (wildcard)
  'mcp__*'
];
```

**Why this is necessary:**
- GitHub Issue #13468: Settings not respected in print mode
- GitHub Issue #581: Non-interactive mode permission bypass issues
- CLI `--allowedTools` flag overrides all settings and works correctly

### Input Format

Messages are sent to Claude CLI stdin as JSON:

```json
{
  "type": "user",
  "message": {
    "role": "user",
    "content": "Your message here"
  }
}
```

### Output Events

Claude CLI outputs JSON events on stdout:

```typescript
// System initialization
{ "type": "system", "subtype": "init", "session_id": "uuid" }

// Assistant message (complete)
{ "type": "assistant", "message": { "role": "assistant", "content": [...] } }

// Streaming delta events
{
  "type": "stream_event",
  "event": {
    "type": "content_block_delta",
    "delta": { "type": "text_delta", "text": "streaming text..." }
  }
}

// End of response
{ "type": "stream_event", "event": { "type": "message_stop" } }

// Final result
{ "type": "result", "message": { "role": "assistant", "content": [...] } }
```

### Event Handling (process-manager.ts)

```typescript
private handleClaudeEvent(sessionId: string, event: ClaudeEvent): void {
  switch (event.type) {
    case 'system':
      // Session initialization
      break;

    case 'assistant':
      // Complete assistant message
      const content = this.extractTextContent(event.message?.content);
      this.emit('output', { sessionId, content, stream: true });
      break;

    case 'stream_event':
      // Streaming deltas
      if (event.event?.type === 'content_block_delta') {
        this.emit('output', {
          sessionId,
          content: event.event.delta?.text || '',
          stream: true
        });
      } else if (event.event?.type === 'message_stop') {
        this.emit('output', { sessionId, content: '', stream: false });
      }
      break;

    case 'result':
      // Final result
      this.emit('output', { sessionId, content, stream: false });
      break;
  }
}
```

## Session Management

### Project Path Encoding

Claude Code stores sessions using encoded project paths:

```
/root/my-project  →  -root-my-project
/home/user/code   →  -home-user-code
```

The encoding replaces `/` with `-` (with leading `-` for absolute paths).

### Decoding (session-manager.ts)

```typescript
private decodeProjectPath(hash: string): string {
  if (hash.startsWith('-')) {
    // Dash-encoded: -root-project → /root/project
    return hash.replace(/-/g, '/');
  }
  // Fallback to base64 decoding
  return Buffer.from(hash, 'base64').toString('utf8');
}
```

### JSONL Parsing

Session files are JSONL (JSON Lines) format. Each line is a JSON object:

```jsonl
{"type":"summary","timestamp":"...","summary":"..."}
{"type":"user","message":{"role":"user","content":"hello"}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"..."},{"type":"tool_use","id":"123","name":"Read","input":{}}]}}
{"type":"tool_result","tool_use_id":"123","content":"file contents..."}
```

### Two-Pass Parsing for Tool Results

To associate tool results with their tool uses:

```typescript
// Pass 1: Collect tool results
const toolResults = new Map<string, ToolResult>();
for (const entry of entries) {
  if (entry.type === 'tool_result') {
    toolResults.set(entry.tool_use_id, {
      content: entry.content,
      isError: entry.is_error
    });
  }
}

// Pass 2: Build messages and attach results
for (const entry of entries) {
  if (entry.type === 'assistant') {
    for (const block of entry.message.content) {
      if (block.type === 'tool_use') {
        const result = toolResults.get(block.id);
        if (result) {
          block.result = result.content;
          block.isError = result.isError;
        }
      }
    }
  }
}
```

## Frontend Components

### URL State Persistence (page.tsx)

```typescript
// Suspense boundary required for useSearchParams in Next.js 15
export default function HomePage() {
  return (
    <Suspense fallback={<LoadingFallback />}>
      <HomePageContent />
    </Suspense>
  );
}

function HomePageContent() {
  const searchParams = useSearchParams();

  // Check URL and localStorage for session
  useEffect(() => {
    const urlSession = searchParams.get('session');
    const storedSession = localStorage.getItem('ccm-last-session');
    if (urlSession || storedSession) {
      setPendingSessionLoad(urlSession || storedSession);
    }
  }, []);

  // Update URL when session changes
  useEffect(() => {
    if (currentSession) {
      const url = new URL(window.location.href);
      url.searchParams.set('session', currentSession.id);
      window.history.replaceState({}, '', url.toString());
      localStorage.setItem('ccm-last-session', currentSession.id);
    }
  }, [currentSession]);
}
```

### Markdown Rendering (message-list.tsx)

```typescript
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

function MarkdownContent({ content }: { content: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        code({ inline, className, children }) {
          if (inline) {
            return <code className="bg-muted px-1 rounded">{children}</code>;
          }
          return (
            <pre className="bg-muted p-3 rounded overflow-x-auto">
              <code>{children}</code>
            </pre>
          );
        },
        // ... other component overrides
      }}
    >
      {content}
    </ReactMarkdown>
  );
}
```

### Tool Use Display (message-list.tsx)

```typescript
function ToolUseDisplay({ tool }: { tool: ToolUse }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="border rounded-lg my-2">
      <button onClick={() => setExpanded(!expanded)}>
        <span>{tool.name}</span>
        {tool.isError && <span className="text-red-500">Error</span>}
        <ChevronDown className={expanded ? 'rotate-180' : ''} />
      </button>

      {expanded && (
        <div className="p-3 space-y-2">
          {/* Input parameters */}
          <div>
            <span>Input:</span>
            <pre>{JSON.stringify(tool.input, null, 2)}</pre>
          </div>

          {/* Result (if available) */}
          {tool.result && (
            <div className={tool.isError ? 'text-red-500' : ''}>
              <span>Result:</span>
              <pre>{tool.result}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
```

## Permissions Configuration

### Settings File Location

`~/.claude/settings.json` - User-level settings that apply to all projects.

### Pre-Approving Permissions

```json
{
  "permissions": {
    "defaultMode": "acceptEdits",
    "allow": [
      "Edit(/root/**)",
      "Read(/root/**)",
      "Bash(npm:*)",
      "Bash(git:*)"
    ]
  }
}
```

### Permission Modes

| Mode | Behavior |
|------|----------|
| `default` | Prompts on first use of each tool |
| `acceptEdits` | Auto-accepts file edits, prompts for bash |
| `bypassPermissions` | Skips all prompts (use with caution) |
| `plan` | Read-only mode, no modifications allowed |

### Allow Pattern Syntax

- `Tool(path)` - Match specific path
- `Tool(path/*)` - Match immediate children
- `Tool(path/**)` - Match recursively
- `Bash(cmd:*)` - Match command prefix
- `WebFetch(domain:example.com)` - Match domain

## Deployment

### Systemd Service Files

**/etc/systemd/system/claude-code-mobile.service:**
```ini
[Unit]
Description=Claude Code Mobile - WebSocket Server
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/root/claude-code-mobile/apps/server
ExecStart=/usr/bin/node dist/index.js
Restart=on-failure
Environment=NODE_ENV=production
EnvironmentFile=/root/claude-code-mobile/.env

[Install]
WantedBy=multi-user.target
```

**/etc/systemd/system/claude-code-mobile-web.service:**
```ini
[Unit]
Description=Claude Code Mobile - Web App
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/root/claude-code-mobile/apps/web
ExecStart=/usr/bin/npm run start -- -p 3001
Restart=on-failure
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

### Traefik Configuration

```yaml
http:
  routers:
    claude-code-mobile:
      rule: "Host(`cc.example.com`)"
      service: claude-code-mobile-web
      tls:
        certResolver: letsencrypt

    claude-code-mobile-ws:
      rule: "Host(`cc.example.com`) && PathPrefix(`/ws`)"
      service: claude-code-mobile-ws
      priority: 100

  services:
    claude-code-mobile-web:
      loadBalancer:
        servers:
          - url: "http://127.0.0.1:3001"

    claude-code-mobile-ws:
      loadBalancer:
        servers:
          - url: "http://127.0.0.1:8081"
```

## Debugging

### Server Logs

```bash
# View live logs
journalctl -u claude-code-mobile.service -f

# Recent logs
journalctl -u claude-code-mobile.service -n 100
```

### Common Issues

**"Unhandled event type: stream_event"**
- The ProcessManager needs to handle `stream_event` type events
- Check that the event handler includes the `stream_event` case

**"Session not found" when resuming**
- Verify the session ID exists in `~/.claude/projects/`
- Check project path decoding is working correctly

**Permission prompts not auto-approved**
- Add permissions to `~/.claude/settings.json`
- Verify `defaultMode` is set to `acceptEdits`

**WebSocket connection fails**
- Check server is running: `curl http://localhost:8081/health`
- Verify Traefik routing for `/ws` path
- Check API token matches between client and server
