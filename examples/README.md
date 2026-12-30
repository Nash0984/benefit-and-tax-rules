# Examples

Each file evaluates the SNAP rule `snap-abawd-medically-unfit-exception` on three facts and prints `"value": true`.
Node 22 is required. Run `npm ci` first for the engine and MCP examples.

| Command | What it uses |
|---|---|
| `node examples/api.mjs` | The live HTTP API. `RULES_API=http://127.0.0.1:8787` points it at a local server. |
| `node examples/engine.mjs` | The engine and the rule files in this checkout |
| `node examples/mcp.mjs` | The MCP server on stdio, started by the example |
