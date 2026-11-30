FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY packages ./packages
COPY scripts ./scripts
COPY docs ./docs
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
ENV TZ=Asia/Shanghai
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3-venv \
  && rm -rf /var/lib/apt/lists/*
ARG YT_DLP_VERSION=2026.11.23
RUN python3 -m venv /opt/wxbridge-media \
  && /opt/wxbridge-media/bin/pip install --no-cache-dir "yt-dlp[default,curl-cffi]==${YT_DLP_VERSION}" \
  && ln -s /opt/wxbridge-media/bin/yt-dlp /usr/local/bin/yt-dlp
COPY package*.json ./
COPY --from=build /app/node_modules ./node_modules
RUN npm prune --omit=dev && npm cache clean --force
RUN npm install -g @openai/codex@0.141.0 --include=optional
COPY --from=build /app/dist ./dist
COPY --from=build /app/docs ./docs
RUN mkdir -p /data/.codexbridge /vault && chown -R node:node /app /data /vault
ENV CODEXBRIDGE_STATE_DIR=/data/.codexbridge
ENV OBSIDIAN_VAULT_PATH=/vault
USER node
CMD ["node", "dist/src/cli.js", "weixin", "serve"]
