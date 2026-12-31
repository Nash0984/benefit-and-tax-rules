# Inner kernel and outer loop

Date: 2026-12-31. Read at commit `8989724`. Status: change 4 (the boundary test) is built. Changes 1 to 3 are proposed.

## Decision

The **inner kernel** computes answers from rules and facts. The **outer loop** changes rules: propose, check, approve, publish. An AI agent may work in the outer loop as a proposer. It may not change the kernel's answers without a person's approval.

## Layers and files

| Layer | Files | May depend on |
| --- | --- | --- |
| Kernel | `rule-engine/rule-book.js`, `rule-engine/rule-book.d.ts`, `rule-engine/jurisdiction-scope.js`, `rule-format/`, `rules/` | Other kernel files and catalog data |
| Independent check | `rule-engine/z3-*`, `rule-engine/proof-check.*`, `rule-checks/`, including the Python copy of the engine in `check-worked-examples.py` | Kernel |
| Outer loop | `rule-import/`, `rule-authoring/`, `rule-publishing/`, `.github/workflows/` | Kernel, check |
| Serving | `rule-lookup/`, `http-api/`, `mcp-server/`, `http-api-worker/`, `rule-browser/`, `rule-engine/microsimulation.js` | Kernel, check |

`screening-tool/` writes rules, so it belongs to the outer loop. `catalogs/` is data that the other layers read.

## Kernel contract

- Input: rule records, a jurisdiction hierarchy, facts and a date.
- Output: a value and the legal sources behind it.
- No network, file system, environment variables, clock or AI model.
- The same input always gives the same output.

`rule-book.js` imports only `jurisdiction-scope.js` today. A text search found no network, environment or current-time call. It only parses dates it is given.

## The outer loop as it exists

| Stage | What exists |
| --- | --- |
| Propose | `rule-authoring/authoring-service.js`, `/v1/authoring/proposals`, `rule-import/` |
| Check | `npm run check-rules` (seven checks), `.github/workflows/checks.yml` |
| Approve | Two or three level approval, where an author cannot approve their own proposal. `CONTRIBUTING.md`: Graham reviews and merges every change. |
| Publish | `publish-rules-to-neon.yml` to staging, then the manual "Release the approved rules" button |

## Rules for an AI agent

- It gets a `policy_author` token only.
- It gets no reviewer, administrator or owner token.
- It gets no `RULES_PUBLISHING_DATABASE_URL` and does not start the release workflow.
- It does not merge pull requests. Branch protection on `main` should enforce this. Its current setting was not checked.
- Its proposals cite a source a person can open.

The code does not tell an agent from a person. These limits come from which credentials the agent holds.

## Changes needed

Each is a separate pull request.

1. **Social Security feeds become data.** `SOCIAL_SECURITY_INCOME_FEEDS` moves from `rule-book.js` to `catalogs/income-feeds.json`. `rule-book.js` imports it and keeps the same exports, so published consumers see no API change. Check that the esbuild bundle in `browser-engine.js` includes the JSON.
2. **California member checks become data.** `CALIFORNIA_SNAP_DECISION_RULE_ID` and `CALIFORNIA_SNAP_MEMBER_CHECKS` move from `program-decisions.js` to `catalogs/decision-member-checks.json`. `answer-requests.js` keeps using the same exports.
3. **Release building stops loading the solver module.** `build-release.js` imports `rule-library.js`, which imports `z3-neurosymbolic.js`. Move the file and catalog readers into `rule-lookup/rule-files.js`, and import that instead.
4. **A test holds the line.** `rule-checks/kernel-boundary.test.js` fails if a kernel file imports outside the kernel and catalogs, or uses `fetch`, `process.env`, `Date.now`, `new Date()` or a `node:` module. `npm run test:unit` already picks up this folder.

Order: 4 first with today's imports, then 1, 2 and 3.

## Not in scope

- Rewriting the engine or the rule format.
- Building the agent itself.
- Moving `microsimulation.js`.
