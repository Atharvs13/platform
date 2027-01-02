# syntax=docker/dockerfile:1
# Build context is the monorepo root:  docker build -f apps/backend/Dockerfile -t mobility-backend .

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/backend/package.json apps/backend/
COPY packages/shared-types/package.json packages/shared-types/
RUN npm ci --omit=dev --workspace=apps/backend --include-workspace-root

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/backend/package.json apps/backend/
COPY packages/shared-types/package.json packages/shared-types/
RUN npm ci --workspace=apps/backend --include-workspace-root
COPY apps/backend apps/backend
RUN npm run build --workspace=apps/backend

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app/apps/backend
COPY --from=deps /app/node_modules /app/node_modules
COPY --from=build /app/apps/backend/dist ./dist
COPY apps/backend/package.json ./
# Run as the unprivileged "node" user. No secrets are baked in: supply them at runtime
# (env vars / orchestrator secrets), never via COPY or ARG.
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=4s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/v1/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main"]
