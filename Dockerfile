# ==========================================
# 1. Builder Stage: Build TypeScript to JavaScript
# ==========================================
FROM node:22-alpine AS builder

WORKDIR /app

# Copy dependency manifests
COPY package*.json tsconfig.json ./

# Install all dependencies (including devDependencies for tsc)
RUN npm ci

# Copy source code and database assets
COPY src/ ./src/

# Compile TypeScript to dist/
RUN npm run build

# ==========================================
# 2. Production Runner Stage: Lightweight Runtime
# ==========================================
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=5050
ENV HOST=0.0.0.0

# Copy dependency manifests
COPY package*.json ./

# Install only production dependencies
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled files from builder
COPY --from=builder /app/dist ./dist

# Copy database schema & migration files (needed for Drizzle migrator at startup)
COPY src/db/ ./src/db/
COPY drizzle.config.ts tsconfig.json ./

# Ensure daily activity log directory is writable by non-root user
RUN mkdir -p /app/logs && chown -R node:node /app/logs

# Run container as non-root user
USER node

EXPOSE 5050

CMD ["sh", "-c", "node dist/db/migrate.js && ([ -z \"$SUPERADMIN_EMAIL\" ] || [ -z \"$SUPERADMIN_PASSWORD\" ] || node dist/db/seed.js) && node dist/index.js"]
