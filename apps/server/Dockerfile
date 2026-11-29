# Build stage
FROM node:22-alpine AS builder

WORKDIR /app

# Install dependencies
COPY package*.json ./
COPY apps/server/package*.json ./apps/server/
COPY packages/shared/package*.json ./packages/shared/

RUN npm install

# Copy source
COPY packages/shared ./packages/shared
COPY apps/server ./apps/server
COPY turbo.json ./

# Build
RUN npm run build --workspace=@claude-code-mobile/shared
RUN npm run build --workspace=@claude-code-mobile/server

# Production stage
FROM node:22-alpine

WORKDIR /app

# Install Claude Code CLI
RUN npm install -g @anthropic-ai/claude-code

# Install git for git operations
RUN apk add --no-cache git curl

# Copy built files (including workspace @claude-code-mobile/shared for node_modules symlink)
COPY --from=builder /app/apps/server/dist ./dist
COPY --from=builder /app/apps/server/package*.json ./
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/node_modules ./node_modules

# Create non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
USER appuser

EXPOSE 8080

CMD ["node", "dist/index.js"]
