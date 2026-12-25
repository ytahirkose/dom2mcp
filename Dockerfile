FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
  chromium \
  ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV DOM2MCP_BROWSER_PATH=/usr/bin/chromium \
  NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY src ./src
COPY tsconfig.json tsconfig.build.json tsconfig.browser.json tsdown.config.ts ./
RUN npm run build && npm prune --omit=dev

USER node

CMD ["sh", "-c", "exec node dist/cli.js mcp \"${DOM2MCP_URL:-https://ytahirkose.github.io/dom2mcp/}\" --no-sandbox"]
