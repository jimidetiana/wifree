FROM node:24-bookworm-slim AS workspace
WORKDIR /app
COPY package.json package-lock.json ./
COPY personal-agent/package.json ./personal-agent/
COPY shared-backend/package.json ./shared-backend/
COPY shared/package.json ./shared/
COPY pool-plugin/package.json ./pool-plugin/
COPY backend-shell/package.json ./backend-shell/

FROM workspace AS build
RUN npm ci
COPY personal-agent/ ./personal-agent/
COPY shared/ ./shared/
RUN npm run build

FROM workspace AS runtime
ENV NODE_ENV=production
RUN npm ci --omit=dev \
    && npm cache clean --force \
    && install -d -o node -g node -m 0700 /var/lib/wifree/data
COPY shared/ ./shared/
USER node

FROM runtime AS shared-backend
COPY shared-backend/server/ ./shared-backend/server/
CMD ["node", "shared-backend/server/index.js"]

FROM runtime AS personal-agent
COPY pool-plugin/ ./pool-plugin/
COPY personal-agent/server/ ./personal-agent/server/
COPY personal-agent/shared/ ./personal-agent/shared/
COPY --from=build /app/personal-agent/dist/ ./personal-agent/dist/
CMD ["node", "personal-agent/server/index.js"]
