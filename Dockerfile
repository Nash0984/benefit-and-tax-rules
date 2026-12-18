# Portable production container for Rules Jawn (Node.js 22 + Python 3 with Z3 and jsonschema)
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=5000 \
    PYTHONUNBUFFERED=1 \
    VIRTUAL_ENV=/opt/venv \
    PATH="/opt/venv/bin:$PATH"

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Python runtime dependencies (z3-solver, jsonschema) into an isolated venv on PATH
COPY requirements.txt ./
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

# Install production Node.js dependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Copy runtime application files, catalogs, schemas, and rule corpus
COPY catalogs/ ./catalogs/
COPY http-api/ ./http-api/
COPY http-api-worker/ ./http-api-worker/
COPY mcp-server/ ./mcp-server/
COPY rule-authoring/ ./rule-authoring/
COPY rule-browser/ ./rule-browser/
COPY rule-checks/ ./rule-checks/
COPY rule-engine/ ./rule-engine/
COPY rule-format/ ./rule-format/
COPY rule-lookup/ ./rule-lookup/
COPY rule-publishing/ ./rule-publishing/
COPY rules/ ./rules/

RUN chown -R node:node /app /opt/venv
USER node

EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 5000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "http-api/start.js"]
