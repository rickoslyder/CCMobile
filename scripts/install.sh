#!/bin/bash
# Installation script for Claude Code Mobile
# Installs dependencies, builds, and optionally sets up systemd services

set -e

cd "$(dirname "$0")/.."
PROJECT_DIR="$(pwd)"

echo "==================================="
echo "Claude Code Mobile - Installation"
echo "==================================="
echo ""

# Check for Node.js
if ! command -v node &> /dev/null; then
  echo "Error: Node.js is not installed"
  echo "Please install Node.js 20+ first"
  exit 1
fi

NODE_VERSION=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_VERSION" -lt 20 ]; then
  echo "Error: Node.js 20+ is required (found v$NODE_VERSION)"
  exit 1
fi

echo "Node.js version: $(node -v)"
echo ""

# Check for .env file
if [ ! -f .env ]; then
  echo "Error: .env file not found"
  echo "Please copy .env.example to .env and configure it"
  exit 1
fi

# Install dependencies
echo "Installing dependencies..."
npm install

# Build shared package
echo ""
echo "Building shared package..."
npm run build --workspace=@claude-code-mobile/shared

# Build server
echo ""
echo "Building server..."
npm run build --workspace=@claude-code-mobile/server

# Build web app
echo ""
echo "Building web app..."
npm run build --workspace=@claude-code-mobile/web

echo ""
echo "==================================="
echo "Build complete!"
echo "==================================="

# Ask about systemd installation
read -p "Install systemd services? (y/N) " -n 1 -r
echo ""

if [[ $REPLY =~ ^[Yy]$ ]]; then
  echo ""
  echo "Installing systemd services..."

  # Copy service files
  sudo cp scripts/claude-code-mobile.service /etc/systemd/system/
  sudo cp scripts/claude-code-mobile-web.service /etc/systemd/system/

  # Update paths in service files
  sudo sed -i "s|/root/claude-code-mobile|$PROJECT_DIR|g" /etc/systemd/system/claude-code-mobile.service
  sudo sed -i "s|/root/claude-code-mobile|$PROJECT_DIR|g" /etc/systemd/system/claude-code-mobile-web.service

  # Reload systemd
  sudo systemctl daemon-reload

  # Enable services
  sudo systemctl enable claude-code-mobile
  sudo systemctl enable claude-code-mobile-web

  echo ""
  echo "Systemd services installed!"
  echo ""
  echo "Commands:"
  echo "  sudo systemctl start claude-code-mobile     # Start WebSocket server"
  echo "  sudo systemctl start claude-code-mobile-web # Start web app"
  echo "  sudo systemctl status claude-code-mobile    # Check status"
  echo "  sudo journalctl -u claude-code-mobile -f    # View logs"
fi

echo ""
echo "==================================="
echo "Installation complete!"
echo "==================================="
echo ""
echo "To start manually:"
echo "  Development: ./scripts/start-dev.sh"
echo "  Production:  ./scripts/start-prod.sh"
echo ""
echo "Ports:"
echo "  WebSocket server: $(grep WS_PORT .env | cut -d'=' -f2)"
echo "  Web app:          $(grep WEB_PORT .env | cut -d'=' -f2)"
echo ""
