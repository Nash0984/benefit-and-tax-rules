# Developer Quickstart Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A developer gets a first correct result from the README.

**Architecture:** Three runnable files in `examples/`, each exporting one function and printing its result when run directly. One test file runs them against this checkout. The README shrinks and links to `docs/`.

**Tech Stack:** Node 22, ES modules, `node:test`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-30-developer-quickstart-design.md`

## Global Constraints
- No changes to rules, engine, API or MCP behavior, or deployed service names.
- No npm package. No `SECURITY.md`.
- `immigration-rules-work/`, `.agents/`, `replit.md` and `docs/handoffs/` stay.
- README near 800 words. Both `<!-- counts:summary -->` and `<!-- counts:detail -->` markers stay in `README.md`.
- Moved sections keep their text. Only relative link paths change.

## Review Focus
1. Example started from another directory: it still finds the repository files.
2. API answers non-200: the error shows the status and body, with no `undefined` result.
3. Date with no rule version in force: the engine error reaches the developer.
4. Dependencies not installed: the README puts `npm ci` before the first local command.
5. Node older than 22: the README states `Node 22` before the first command.

## Shared values
Rule `snap-abawd-medically-unfit-exception`; day `2026-12-30`; expected value `true`; facts
`{ receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false }`.

---

### Task 1: Tested examples

**Files:**
- Create: `examples/engine.mjs`, `examples/api.mjs`, `examples/mcp.mjs`, `examples/README.md`, `examples/examples.test.js`
- Modify: `package.json` (append `"examples/*.test.js"` to `test:unit`)

**Interfaces:**
- Produces:
  - `engine.mjs`: `runEngineExample({ on = '2026-12-30' } = {}) -> { value, explanation }`, using `readRuleFiles`, `readCatalogs` and `new RuleBook(records, { jurisdictionHierarchy })`.
  - `api.mjs`: `async runApiExample({ baseUrl = process.env.RULES_API ?? 'https://rules.appliedpolicysystems.com' } = {}) -> response JSON`, a `POST /v1/rules/{id}/evaluate` with `{ facts, on }`.
  - `mcp.mjs`: `async runMcpExample() -> structuredContent`. Spawns `mcp-server/start.js` by a path from `import.meta.url`, sends `initialize` (protocol `2025-06-18`) and `tools/call evaluate_rule`, then closes stdin.

- [ ] **Step 1: Write the failing tests**

```js
const service = loadRuleService();

test('engine example', () => {
  assert.equal(runEngineExample().value, true);
  assert.throws(() => runEngineExample({ on: '1900-01-01' }), /no version in force/);
});
test('api example against a local server', async (t) => {
  const server = createApi(service, { log() {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await runApiExample({ baseUrl })).value, true);
  await assert.rejects(runApiExample({ baseUrl: `${baseUrl}/missing` }), /404/);
});
test('mcp example', async () => {
  assert.equal((await runMcpExample()).value, true);
});
test('each example runs from another directory', () => {
  for (const file of ['engine.mjs', 'mcp.mjs']) {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], { cwd: tmpdir(), encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /true/);
  }
});
```

- [ ] **Step 2:** Run `node --test "examples/*.test.js"`. Expected: FAIL, module not found.
- [ ] **Step 3:** Write the three examples, each running its function only when executed directly. Add `examples/README.md` with one command per file. Update `test:unit`.
- [ ] **Step 4:** Run `node --test "examples/*.test.js"` (PASS), then `node examples/api.mjs` against the live API (prints `true`).
- [ ] **Step 5:** Commit `Add tested quickstart examples`.

### Task 2: README, docs and CONTRIBUTING.md

**Files:**
- Modify: `README.md`
- Create: `CONTRIBUTING.md`, `docs/repository-name.md`, `docs/api-and-mcp.md`, `docs/deployment.md`, `docs/rule-sources.md`
- Test: `examples/examples.test.js`

**Interfaces:**
- Consumes: the three example paths from Task 1.

| README section now | Goes to |
|---|---|
| Name | `docs/repository-name.md` |
| Reading the rules (API, MCP, dashboard) | `docs/api-and-mcp.md` |
| Portable container, Where each part runs, Published releases | `docs/deployment.md` |
| What is in it (table), Un-ingested candidates | `docs/rule-sources.md`; the counts paragraph stays in README |
| How to change a rule | `CONTRIBUTING.md` |

New README order: intro, Quickstart, License, How an app uses these rules, Repository layout (with Where rules live), What is in it, links.

- [ ] **Step 1: Write the failing test**

```js
test('readme quickstart and contributing guide', () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const readme = read('README.md');
  for (const s of ['Node 22', 'npm ci', 'examples/engine.mjs', 'examples/api.mjs', 'examples/mcp.mjs', 'CONTRIBUTING.md']) assert.ok(readme.includes(s), s);
  assert.ok(readme.indexOf('npm ci') < readme.indexOf('node examples/engine.mjs'));
  assert.ok(readme.split(/\s+/).length < 1000);
  assert.match(read('CONTRIBUTING.md'), /npm run check-rules/);
  for (const doc of ['README.md', 'CONTRIBUTING.md', 'docs/repository-name.md', 'docs/api-and-mcp.md', 'docs/deployment.md', 'docs/rule-sources.md']) {
    for (const [, link] of read(doc).matchAll(/\]\((?!https?:|#)([^)#]+)/g)) {
      assert.ok(existsSync(new URL(link, new URL(`../${doc}`, import.meta.url))), `${doc}: ${link}`);
    }
  }
});
```

- [ ] **Step 2:** Run `node --test "examples/*.test.js"`. Expected: FAIL on `examples/engine.mjs`.
- [ ] **Step 3:** Move the sections per the table and rewrite the README. `CONTRIBUTING.md` covers setup (`npm ci`, `python3 -m pip install -r requirements.txt`), the rule change steps, checks, and pull request review. Issues are off, so pull requests are the contact route.
- [ ] **Step 4:** Run `node --test "examples/*.test.js"` and `node rule-checks/readme-counts.js`. Expected: PASS and counts match.
- [ ] **Step 5:** Commit `Add developer quickstart and contributing guide`.

### Task 3: Final verification

- [ ] **Step 1:** Run `npm run check-rules` and `npm run test:unit`. Expected: exit 0 for both.
- [ ] **Step 2:** In a fresh clone in the scratchpad directory, run each README command as written. Expected: each prints a result.
- [ ] **Step 3:** Push, and update the description of PR #175.
