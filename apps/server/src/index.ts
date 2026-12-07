import { config } from 'dotenv';
import { createAppServer } from './server.js';

config();

const PORT = parseInt(process.env.PORT || '8080', 10);
const appServer = createAppServer({ port: PORT });

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[Server] Shutting down...');

  const forceExitTimer = setTimeout(() => {
    console.error('[Server] Forcing exit after shutdown timeout');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  try {
    await appServer.close();
    console.log('[Server] Shutdown complete');
    process.exit(0);
  } catch (err) {
    console.error('[Server] Error during shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => {
  void shutdown();
});
process.on('SIGINT', () => {
  void shutdown();
});

void appServer.start().then(({ port }) => {
  console.log(`[Server] Claude Code Mobile server running on port ${port}`);
  console.log(`[Server] WebSocket endpoint: ws://localhost:${port}`);
  console.log(`[Server] Health check: http://localhost:${port}/health`);

  if (appServer.authConfig.allowInsecureDevNoAuth) {
    console.log('[Server] WARNING: Running in explicit development mode without authentication');
  } else if (!appServer.authConfig.apiKey && !appServer.authConfig.jwtSecret) {
    console.warn(
      '[Server] WARNING: Neither API_KEY nor JWT_SECRET is set in non-development mode; all connections will fail closed (4001).'
    );
  }
});
