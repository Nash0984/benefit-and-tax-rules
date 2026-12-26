# Build the pinned Ethos proof checker and matching cvc5 CPC signatures without adding build tools to the runtime image
FROM debian:trixie-slim AS proof-checker-builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git cmake g++ make libgmp-dev \
    && rm -rf /var/lib/apt/lists/*

COPY scripts/ci/install-proof-checker.sh /tmp/install-proof-checker.sh
RUN chmod +x /tmp/install-proof-checker.sh \
    && /tmp/install-proof-checker.sh /tmp/proof-checker \
    && install -D -m 0755 /tmp/proof-checker/ethos/build/src/ethos /opt/proof-checker/ethos \
    && cp -r /tmp/proof-checker/cvc5/proofs/eo/cpc /opt/proof-checker/cpc \
    && rm -rf /tmp/proof-checker /tmp/install-proof-checker.sh

# Portable production container for Rules Jawn (Node.js 22 + Python 3 with Z3, cvc5, jsonschema, and Ethos)
FROM node:22-trixie-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=5000 \
    PYTHONUNBUFFERED=1 \
    VIRTUAL_ENV=/opt/venv \
    ETHOS_BIN=/opt/proof-checker/ethos \
    CPC_SIGNATURE_DIR=/opt/proof-checker/cpc \
    PATH="/opt/venv/bin:$PATH"

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates libgmp10 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install hashed Python runtime dependencies (z3-solver, cvc5, jsonschema) into an isolated venv on PATH
COPY requirements.lock ./
RUN python3 -m venv /opt/venv \
    && PIP_CONFIG_FILE=/dev/null /opt/venv/bin/pip install --no-cache-dir --disable-pip-version-check --only-binary :all: --require-hashes -r requirements.lock

COPY --from=proof-checker-builder --chown=node:node /opt/proof-checker /opt/proof-checker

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
