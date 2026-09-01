FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY node_modules ./node_modules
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
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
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
