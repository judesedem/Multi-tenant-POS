FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-alpine
ARG APP_VERSION=dev
ENV NODE_ENV=production APP_VERSION=$APP_VERSION
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY db ./db
COPY src ./src
COPY public ./public
COPY helper ./helper
COPY test ./test
COPY load ./load
USER node
EXPOSE 8080
# US-905: healthy = ready for traffic (database up, migrations applied, not draining).
HEALTHCHECK --interval=5s --timeout=3s --start-period=20s --retries=5 \
  CMD wget -qO- http://127.0.0.1:8080/api/ready || exit 1
# node runs as PID 1 so it receives SIGTERM and shuts down gracefully.
STOPSIGNAL SIGTERM
CMD ["sh", "-c", "node src/migrate.js && exec node src/server.js"]
