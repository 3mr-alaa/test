# ---- build stage ----------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && cp -r src/store/migrations dist/src/store/migrations

# ---- production dependencies ----------------------------------------------
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- runtime ---------------------------------------------------------------
FROM node:22-alpine AS runtime
RUN apk add --no-cache tini && addgroup -S switch && adduser -S switch -G switch
WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps  --chown=switch:switch /app/node_modules ./node_modules
COPY --from=build --chown=switch:switch /app/dist ./dist
COPY --chown=switch:switch package.json ./

USER switch
EXPOSE 8080 8583

HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.HTTP_PORT||8080)+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# tini reaps zombies and forwards SIGTERM so the graceful shutdown path runs.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/src/index.js"]
