# Developer quickstart: design

Status: awaiting approval.

## Intent
A developer who wants to reuse the rules gets a first correct result from the README.

## Goals
- README near 800 words, with quickstart and license summary near the top.
- Tested examples for the live API, the local engine and the MCP server.
- `CONTRIBUTING.md` at the root.

## Non-goals
- No changes to rules, engine, API or MCP behavior, or deployed service names.
- No npm package.
- No removal of `immigration-rules-work/`, `.agents/`, `replit.md` or `docs/handoffs/`.
- No `SECURITY.md`.

## Approaches
| Approach | Trade-off | Picked |
|---|---|---|
| A. Docs cleanup | Smallest, but developers assemble the first call themselves | No |
| B. Developer quickstart | Examples need a test to stay correct | Yes |
| C. Installable package | Easiest reuse, but adds release upkeep | No |

## Parts
- `examples/`: one runnable file each for the HTTP API, `RuleBook` and MCP, plus a short `README.md`.
- `examples/examples.test.js`: runs all three against this checkout, added to `test:unit`.
  The API example takes a base URL, so the test uses a local server and needs no network.
- Root `README.md`: what it is, quickstart, license, layout, links.
  Removed sections move to `docs/` with their text unchanged. The count markers keep working.
- `CONTRIBUTING.md`: setup, how to change a rule, `npm run check-rules`, pull request review.
  Issues are turned off, so pull requests are the contact route.

## Done when
`npm run check-rules` and `npm run test:unit` pass, and each README command has been run as written.

## Left to the builder
The example rule, file names inside `docs/`, and exact wording.
