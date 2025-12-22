#!/bin/bash
# Production mode startup script
# Builds and runs both server and web app

set -e

cd "$(dirname "$0")/.."

# Load environment variables
if [ -f .env ]; then
  export $(grep -v '^#' .env | xargs)
fi

echo "==================================="
echo "Claude Code Mobile - Production"
echo "==================================="

# Check if node_modules exist
if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  npm install --production=false
fi

# Build all packages
echo ""
echo "Building packages..."
npm run build

# Start both services
echo ""
echo "Starting production servers..."
echo "  WebSocket server: http://localhost:${WS_PORT:-8081}"
echo "  Web app: http://localhost:${WEB_PORT:-3001}"
echo ""

# Set production environment
export NODE_ENV=production
export NEXT_PUBLIC_WS_URL="ws://localhost:${WS_PORT:-8081}"

# Run both in parallel using PM2 if available, otherwise use node directly
if command -v pm2 &> /dev/null; then
  echo "Using PM2 for process management..."

  pm2 start apps/server/dist/index.js \
    --name "ccm-server" \
    --cwd "$(pwd)" \
    --env production

  pm2 start npm \
    --name "ccm-web" \
    --cwd "$(pwd)/apps/web" \
    -- start -- -p ${WEB_PORT:-3001}

  pm2 logs
else
  echo "Using concurrently (install PM2 for better process management)..."

  npx concurrently \
    --names "server,web" \
    --prefix-colors "cyan,magenta" \
    --kill-others \
    "node apps/server/dist/index.js" \
    "npm run start --workspace=@claude-code-mobile/web -- -p ${WEB_PORT:-3001}"
fi
