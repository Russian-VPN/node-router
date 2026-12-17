FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY web ./web
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-bookworm-slim
ENV NODE_ENV=production PORT=3001 BIND_HOST=0.0.0.0 DATA_DIR=/data
WORKDIR /app
COPY requirements.txt ./
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv && python3 -m venv .venv && .venv/bin/pip install --no-cache-dir -r requirements.txt && rm -rf /var/lib/apt/lists/*
COPY inventory ./inventory
RUN mkdir -p /data && chown node:node /data
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
COPY private ./private
COPY --from=dependencies /app/private/assets ./private/assets
USER node
EXPOSE 3001
CMD ["node", "src/server.js"]
