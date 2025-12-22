#!/bin/bash
# Development mode startup script
# Runs both server and web app in development mode

set -e

cd "$(dirname "$0")/.."

# Load environment variables
if [ -f .env ]; then
  export $(grep -v '^#' .env | xargs)
fi

# Check if node_modules exist
if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  npm install
fi

# Build shared package
echo "Building shared package..."
npm run build --workspace=@claude-code-mobile/shared

# Start both services
echo "Starting development servers..."
echo "  WebSocket server: http://localhost:${WS_PORT:-8081}"
echo "  Web app: http://localhost:${WEB_PORT:-3001}"
echo ""

# Run both in parallel
npx concurrently \
  --names "server,web" \
  --prefix-colors "cyan,magenta" \
  "npm run dev --workspace=@claude-code-mobile/server" \
  "NEXT_PUBLIC_WS_URL=ws://localhost:${WS_PORT:-8081} npm run dev --workspace=@claude-code-mobile/web -- -p ${WEB_PORT:-3001}"
