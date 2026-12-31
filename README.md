# Rules Jawn (`rules-jawn`)

Rules Jawn is the shared registry of dated, legally cited US benefit and tax rules for the JAWN platform suite (`jawnarch`, `tax-and-benefits-jawn`, `JAWNmono1`, `qc_platform`, `partner-change-reporting`, `tax-benefits-policy-system`, `tax-roundtable-companion-site`, `apsllccode`, and `graham-oneill-website`), and the engine and services that run them. It holds <!-- counts:summary -->7,746 rule files across 104 programs, 61 jurisdictions, and 1,655 facts<!-- /counts:summary -->. One JavaScript engine (`rule-engine/rule-book.js`) evaluates a rule on household facts for a day, and an optional Z3 check (`rule-engine/z3-neurosymbolic.js`) works the same rule out independently. The rules are served three ways: an HTTP API with a rule browser (rule search, legal quotes, household roster screening, microsimulation and a workflow for proposing rule changes), an MCP server, and a Cloudflare Worker that serves immutable published releases to browsers and other apps.

Following standard Rules-as-Code practice (OpenFisca, PolicyEngine, Catala, and OASIS LegalRuleML), runtime inclusion is governed by lifecycle `status` (`active`, `draft`, `retired`) and `effective` dates, with legal provenance carried by `legal_basis` citations (optional verbatim excerpts, no bespoke numeric evidence-tier gates). `rule-format/rule-format.md` describes the format in full.

`npm run check-rules` runs corpus validation and worked-example checks; those checks verify the records and engine, and do not perform a user's eligibility workflow. Runtime evaluation goes through `RuleBook`, the HTTP API, MCP tools, the published Worker, or release packs fetched from the API.

## Quickstart

Node 22 is required. One call to the live API needs no install:

```sh
curl -s -X POST https://rules.appliedpolicysystems.com/v1/rules/snap-abawd-medically-unfit-exception/evaluate \
  -H 'content-type: application/json' \
  -d '{"facts":{"receivesDisabilityBenefits":true,"obviouslyUnfitPerStateAgency":false,"hasMedicalPersonnelStatementOfUnfitness":false},"on":"2026-12-30"}'
```

The answer holds `"value": true`, with the legal sources behind it. The same call from a checkout:

```sh
git clone https://github.com/Nash0984/rules-jawn.git
cd rules-jawn
npm ci
node examples/api.mjs      # live HTTP API
node examples/engine.mjs   # engine on the local rule files
node examples/mcp.mjs      # MCP server on stdio
```

See [the examples](examples/README.md), [the HTTP API and MCP server](docs/api-and-mcp.md) and [the rule format](rule-format/rule-format.md).

## License

- **Code and tooling:** Licensed under the Apache License, Version 2.0 (see `LICENSE`).
- **Rule records (`rules/`):** Dedicated to the public domain under CC0 1.0 Universal (see `LICENSE-CC0`).

## How an app uses these rules

Apps can use the shared rules in either of two supported ways:

1. **Call the live API.** Unversioned routes use the production release by default; add `?channel=staging` to inspect or test the staging release. Published responses identify the release used. This avoids copying a rule set into the app, but each request depends on the API being reachable.
2. **Run rules locally from release packs.** Resolve `GET /v1/releases/latest` (or add `?channel=staging`), then fetch the pack and engine under that exact release's commit. Verify the pack's rule hashes against its manifest before evaluating. A consumer that needs updates must refresh its selected release; this repository does not currently provide a general client updater.

Use an exact-release route when a test, replay, or audit needs a fixed historical release. That is different from requiring every app to hard-code a commit for routine policy updates. In either mode, `RuleBook.value(id, facts, day)` evaluates a rule and `explain(id, day)` returns its title, effective version, and sources. App code maps its own screens to facts and presents the results; it does not decide eligibility or figures independently.

An agency's own changes are saved as its own versions in its deployment (see "Editing in an app" in `rule-format/rule-format.md`). The published Worker code now supports named staging and production channels and a hash-verified promotion, started by a button on GitHub or from the command line; it does not provide a role-separated approval workflow. See [Rule distribution and architecture comparison](docs/rule-distribution-and-comparison.md) for reference patterns and remaining limits.

## Repository layout

| Folder | What it holds |
|---|---|
| `rules/` | The rules: `rules/<jurisdiction>/<program>/<rule>.json` |
| `examples/` | Tested examples for the API, engine and MCP server |
| `rule-format/` | The rule format and its JSON Schema |
| `rule-engine/` | The engine (`rule-book.js`) |
| `catalogs/` | Programs, jurisdictions and facts |
| `rule-checks/` | Checks every change must pass |
| `rule-import/` | Converter for new qc_platform records |
| `rule-lookup/` | Library behind the API and MCP server |
| `rule-authoring/` | Proposing and reviewing rule changes |
| `http-api/` | The HTTP API |
| `mcp-server/` | The MCP server |
| `rule-browser/` | Web page to search and try rules |
| `rule-publishing/` | Building and publishing releases |
| `http-api-worker/` | Cloudflare Worker that serves releases |
| `docs/` | Longer notes |
| `scripts/` | Build, deploy and report scripts |
| `screening-tool/` | Writes the screening tool's SNAP rules, with FNS's FY 2026 utility allowance table. Run it again after a change |

## Where rules live

`rules/<jurisdiction>/<program>/<rule>.json`. Federal rules sit under `rules/US/`, and each jurisdiction's own rules under its code, such as `rules/PA/` or a county or city code such as `rules/PHL/`.

## What is in it

<!-- counts:detail -->In `1.2.0`: **7,746 rules** under `rules/` with **9,820 dated versions** (9,364 active, 49 draft, 407 retired), across **104 programs**, **61 jurisdictions**, **1,655 cataloged facts**, and **6,804 `former_ids`**<!-- /counts:detail -->, all carrying `legal_basis` citations and verified by `npm run check-rules` (JSON Schema, worked examples in Python and Node, quote hash verification, and native Python Z3).

Sources are listed in [Rule sources](docs/rule-sources.md).

## More

- [Contributing](CONTRIBUTING.md)
- [Using the JAWN logo](docs/jawn-wordmark.md)
- [Deployment and published releases](docs/deployment.md)
- [Repository name and the older `benefit-and-tax-rules` names](docs/repository-name.md)
- [Rule distribution and architecture comparison](docs/rule-distribution-and-comparison.md)
