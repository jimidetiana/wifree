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
# 证件图片本地 OCR 兜底（视觉模型未配/不支持图片时）：tesseract + 简体中文
USER root
RUN sed -i 's|deb.debian.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-chi-sim \
    && rm -rf /var/lib/apt/lists/*
USER node
COPY pool-plugin/ ./pool-plugin/
COPY personal-agent/server/ ./personal-agent/server/
COPY personal-agent/shared/ ./personal-agent/shared/
COPY --from=build /app/personal-agent/dist/ ./personal-agent/dist/
CMD ["node", "personal-agent/server/index.js"]

# directory 零第三方依赖，独立于 npm workspaces，不触发 npm ci，避免破坏现有锁文件与镜像构建
FROM node:24-bookworm-slim AS directory
WORKDIR /app
ENV NODE_ENV=production
RUN install -d -o node -g node -m 0700 /var/lib/wifree/data
COPY --chown=node:node directory/ ./directory/
RUN chmod -R a+rX /app/directory
USER node
CMD ["node", "directory/server.js"]
