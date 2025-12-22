# Claude Code Mobile

A mobile-friendly Progressive Web App (PWA) for running and managing Claude Code sessions on your self-hosted server.

## Features

- **Mobile-First UI** - Touch-optimized interface built with shadcn/ui
- **Real-time Streaming** - WebSocket-based communication with Claude CLI using stream-json mode
- **Session Management** - View, resume, and manage Claude Code sessions
- **Session Continuity** - URL and localStorage persistence to restore sessions after page refresh
- **Tool Results Display** - Collapsible sections showing tool inputs/outputs with syntax highlighting
- **Markdown Rendering** - Full GitHub-flavored markdown support with code blocks
- **Settings Panel** - Theme switching (light/dark/system), font sizes, haptic feedback, and more
- **Voice Input** - Web Speech API for hands-free input
- **Push Notifications** - Get notified when tasks complete
- **Offline Support** - IndexedDB queue for offline message storage
- **PWA Installable** - Add to home screen for native app experience
- **Headless Permission Bypass** - Pre-approved tools via `--allowedTools` for seamless automation

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        MOBILE DEVICE                            │
│  ┌───────────────────────────────────────────────────────────┐  │
│  │                    PWA (Next.js 15)                        │  │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐ │  │
│  │  │   Chat UI   │  │ File Editor │  │   Session Picker    │ │  │
│  │  │  (shadcn)   │  │ (CodeMirror)│  │   (Vaul Drawer)     │ │  │
│  │  └──────┬──────┘  └──────┬──────┘  └──────────┬──────────┘ │  │
│  │         └────────────────┼─────────────────────┘            │  │
│  │              ┌───────────▼───────────┐                      │  │
│  │              │   WebSocket Client    │                      │  │
│  │              └───────────┬───────────┘                      │  │
│  └──────────────────────────┼────────────────────────────────┘  │
└─────────────────────────────┼───────────────────────────────────┘
                              │ wss://
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                         YOUR SERVER                             │
│  ┌───────────────────────────────────────────────────────────┐  │
│  │                   Node.js Backend                          │  │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐ │  │
│  │  │  WebSocket  │  │   Session   │  │    File System      │ │  │
│  │  │   Server    │  │   Manager   │  │      Watcher        │ │  │
│  │  └──────┬──────┘  └──────┬──────┘  └──────────┬──────────┘ │  │
│  │         └────────────────┼─────────────────────┘            │  │
│  │              ┌───────────▼───────────┐                      │  │
│  │              │   Process Manager     │                      │  │
│  │              │   (Claude CLI)        │                      │  │
│  │              └───────────────────────┘                      │  │
│  └───────────────────────────────────────────────────────────┘  │
│                                                                 │
│  ~/.claude/projects/<project-hash>/<session-id>.jsonl           │
└─────────────────────────────────────────────────────────────────┘
```

## Prerequisites

- Node.js 18+
- Claude Code CLI installed and authenticated (`claude` command available)
- Domain with SSL (for PWA features like push notifications)

## Quick Start

### 1. Clone and Install

```bash
cd /root/claude-code-mobile
npm install
```

### 2. Configure Environment

Copy and edit the environment file:

```bash
cp .env.example .env
# Edit .env with your settings
```

Required environment variables:

| Variable | Description | Example |
|----------|-------------|---------|
| `API_KEY` | Authentication key for the API | `openssl rand -hex 32` |
| `JWT_SECRET` | Secret for signing JWT tokens | `openssl rand -hex 64` |
| `PORT` | WebSocket server port | `8081` |
| `WEB_PORT` | Next.js web app port | `3001` |
| `VAPID_PUBLIC_KEY` | Push notification public key | Generated with `web-push` |
| `VAPID_PRIVATE_KEY` | Push notification private key | Generated with `web-push` |
| `VAPID_EMAIL` | Contact email for push notifications | `you@example.com` |

Generate VAPID keys:
```bash
npx web-push generate-vapid-keys
```

### 3. Build

```bash
npm run build
```

### 4. Start Services

```bash
# Start WebSocket server
source .env
node apps/server/dist/index.js &

# Start web app
cd apps/web && PORT=$WEB_PORT npx next start -p $WEB_PORT &
```

Or use the convenience scripts:
```bash
./scripts/start-prod.sh
```

### 5. Access the App

- **Local:** http://localhost:3001
- **Network:** http://YOUR_SERVER_IP:3001
- **With domain:** https://your-domain.com

## Configuration

### Environment Variables

```bash
# Authentication
API_KEY=your-api-key-here
JWT_SECRET=your-jwt-secret-here

# Server ports
PORT=8081                    # WebSocket server
WEB_PORT=3001               # Next.js app

# Claude CLI
CLAUDE_PATH=claude          # Path to Claude CLI
MAX_SESSIONS=5              # Max concurrent sessions
PROJECTS_DIR=/root          # Projects directory

# Push Notifications (VAPID)
VAPID_PUBLIC_KEY=...
VAPID_PRIVATE_KEY=...
VAPID_EMAIL=you@example.com

# Domain (for production)
DOMAIN=your-domain.com
```

### Nginx Reverse Proxy (Production)

```nginx
server {
    listen 443 ssl http2;
    server_name your-domain.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    # Web app
    location / {
        proxy_pass http://localhost:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }

    # WebSocket server
    location /ws {
        proxy_pass http://localhost:8081;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 86400;
    }
}
```

### Systemd Services

Install the systemd service files:

```bash
sudo cp scripts/claude-code-mobile.service /etc/systemd/system/
sudo cp scripts/claude-code-mobile-web.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable claude-code-mobile claude-code-mobile-web
sudo systemctl start claude-code-mobile claude-code-mobile-web
```

## Project Structure

```
claude-code-mobile/
├── apps/
│   ├── web/                    # Next.js 15 PWA
│   │   ├── app/               # App Router pages
│   │   │   ├── api/           # API routes (push notifications)
│   │   │   ├── manifest.webmanifest/
│   │   │   └── page.tsx       # Main chat interface
│   │   ├── components/
│   │   │   ├── ui/            # shadcn/ui components
│   │   │   └── chat/          # Chat components
│   │   ├── hooks/             # React hooks
│   │   │   ├── use-websocket.ts
│   │   │   ├── use-offline-queue.ts
│   │   │   └── use-push-notifications.ts
│   │   └── lib/               # Utilities
│   └── server/                # WebSocket server
│       └── src/
│           ├── index.ts       # Main server
│           ├── process-manager.ts  # Claude CLI management
│           └── session-manager.ts  # JSONL session parsing
├── packages/
│   └── shared/                # Shared types
│       └── types.ts
├── scripts/                   # Startup scripts
├── .env                       # Environment config
└── package.json              # Monorepo root
```

## API Reference

### WebSocket Protocol

Connect to: `ws://localhost:8081?token=YOUR_API_KEY`

#### Client Messages

```typescript
// Start a new session
{ type: 'start', projectPath: '/path/to/project', resume?: 'session-id' }

// Send input to Claude
{ type: 'input', sessionId: 'uuid', content: 'your message' }

// Stop a session
{ type: 'stop', sessionId: 'uuid' }

// Subscribe to session updates
{ type: 'subscribe', sessionId: 'uuid' }

// List projects
{ type: 'list-projects' }

// List sessions for a project
{ type: 'list-sessions', projectId: 'hash' }

// Get session messages
{ type: 'get-messages', sessionId: 'uuid' }

// File operations
{ type: 'list-files', projectPath: '/path' }
{ type: 'read-file', filePath: '/path/to/file' }
{ type: 'write-file', filePath: '/path', content: '...' }

// Git operations
{ type: 'git-status', projectPath: '/path' }
```

#### Server Messages

```typescript
// Connection established
{ type: 'connected', version: '1.0.0' }

// Claude output (streaming)
{ type: 'output', sessionId: 'uuid', content: '...', stream: true }

// Session status change
{ type: 'status', sessionId: 'uuid', status: 'running' | 'idle' | 'error' }

// Session created
{ type: 'session-created', sessionId: 'uuid' }

// Error
{ type: 'error', message: '...', code?: 'AUTH_REQUIRED' }
```

### REST API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/push/subscribe` | POST | Subscribe to push notifications |
| `/api/push/unsubscribe` | POST | Unsubscribe from push notifications |
| `/health` (port 8081) | GET | Server health check |

## Development

### Setup

```bash
# Install dependencies
npm install

# Start development servers (with hot reload)
npm run dev
```

### Build

```bash
# Build all packages
npm run build

# Build specific package
npm run build --workspace=@claude-code-mobile/web
npm run build --workspace=@claude-code-mobile/server
```

### Testing

```bash
# Run tests
npm test

# Type checking
npm run typecheck
```

## Troubleshooting

### Port Already in Use

Check which process is using the port:
```bash
ss -tlnp | grep :8081
ss -tlnp | grep :3001
```

Kill the process or use different ports in `.env`.

### WebSocket Connection Failed

1. Check the server is running: `curl http://localhost:8081/health`
2. Verify API_KEY matches in client and server
3. Check firewall rules allow the port

### Claude CLI Not Found

Ensure Claude Code is installed and in PATH:
```bash
which claude
claude --version
```

Or set `CLAUDE_PATH` in `.env` to the full path.

### Session Files Not Found

The app looks for sessions in `~/.claude/projects/`. Ensure Claude Code has been used at least once to create this directory.

## Security Considerations

- **API Key**: Keep your API_KEY secret. It's used to authenticate WebSocket connections.
- **JWT Secret**: Use a strong, random JWT_SECRET in production.
- **HTTPS**: Always use HTTPS in production for secure WebSocket connections (wss://).
- **Firewall**: Only expose necessary ports (typically just 443 via reverse proxy).

## Claude Code Permissions Configuration

For automated/headless use from the mobile app, you may want to pre-approve permissions. Add this to `~/.claude/settings.json`:

```json
{
  "permissions": {
    "defaultMode": "acceptEdits",
    "allow": [
      "Edit(/root/claude-code-mobile/**)",
      "Edit(/your/project/path/**)",
      "Read(/root/**)",
      "Bash(npm:*)",
      "Bash(npx:*)",
      "Bash(node:*)",
      "Bash(git:*)"
    ]
  }
}
```

**Permission Modes:**
- `default` - Prompts for permission on first use
- `acceptEdits` - Auto-accepts file edit permissions (recommended for mobile)
- `bypassPermissions` - Skips ALL permission prompts (use with caution)

See [Claude Code IAM Documentation](https://docs.anthropic.com/en/docs/claude-code/settings#permissions) for more details.

## Changelog

### December 2024

#### Stream-JSON CLI Integration
- **Breaking Change**: ProcessManager now uses `--output-format stream-json` mode instead of raw stdout
- Proper handling of Claude API streaming events (`stream_event`, `content_block_delta`, `message_stop`)
- Session persistence with `--session-id` and `--resume` flags
- Input sent as JSON format via stdin for multi-turn conversations

#### Tool Results Display
- Tool use blocks now show collapsible results with associated `tool_result` data
- Two-pass JSONL parsing links `tool_result` entries to their `tool_use` by `tool_use_id`
- Syntax-highlighted input parameters and output content
- Error states displayed with red styling

#### Markdown Rendering
- Added `react-markdown` with `remark-gfm` for GitHub-flavored markdown
- Custom styling for headings, code blocks, lists, tables, and links
- Inline code and fenced code blocks with proper formatting
- Automatic link handling with external link indicators

#### Session Continuity
- URL persistence: Session ID stored in URL as `?session=<id>` for bookmarking
- localStorage persistence: Last viewed session saved and auto-restored
- Auto-load session from URL or localStorage on page load
- Proper Suspense boundary for Next.js 15 useSearchParams

#### Session Resume Fix
- Fixed project path decoding (dash-encoded paths like `-root` → `/root`)
- Auto-resume logic when sending messages to historical sessions
- Proper session subscription on resume

#### PWA Improvements
- Generated PWA icons (192x192, 512x512, maskable variants)
- Fixed manifest.webmanifest icon paths
- Added placeholder screenshots for install prompt

#### Settings Panel
- Full settings drawer with theme, font size, and behavior options
- Theme switching: Light, Dark, System (follows OS preference)
- Flash-free theme initialization via inline script before React hydration
- Haptic feedback toggle for touch interactions
- Auto-resume session toggle
- Push notification controls
- Debug mode and WebSocket URL override options
- Clear data and reset settings functionality

#### Headless Permission Bypass
- Added `--allowedTools` CLI flag with comprehensive pre-approved tool list
- Bypasses permission prompts in non-interactive mode (known Claude CLI bug workaround)
- Pre-approved tools: Read, Edit, Write, Glob, Grep, common Bash commands, WebFetch, WebSearch, LSP, MCP tools

#### Bug Fixes
- Fixed stale closure issues with React refs for callbacks
- Fixed crypto.randomUUID compatibility for older browsers
- Fixed JSONL parsing for multi-line tool content
- Added error toast auto-dismiss after 5 seconds
- Fixed TypeScript implicit any type in WebSocket client forEach

## License

MIT

## Credits

Built with:
- [Next.js 15](https://nextjs.org/)
- [shadcn/ui](https://ui.shadcn.com/)
- [Tailwind CSS](https://tailwindcss.com/)
- [WebSocket (ws)](https://github.com/websockets/ws)
- [Claude Code](https://claude.ai/claude-code)
