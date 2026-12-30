# Repository name

## Name

The repository is `Nash0984/rules-jawn`, formerly `Nash0984/benefit-and-tax-rules`. GitHub redirects the old address. Some names outside the repository stay as they were, because changing them moves a live resource or breaks a link that records history:

| Still named `benefit-and-tax-rules` | Where | Why it stays |
|---|---|---|
| Worker `benefit-and-tax-rules-api` | Cloudflare, and the screener's default API address `benefit-and-tax-rules-api.graham-oneill.workers.dev` | A Worker cannot be renamed in place. A new name makes a new Worker with a new address, no secrets and no Workers Builds link. |
| Neon project `benefit-and-tax-rules` (id `broad-bar-70648853`) | Neon | Only a display name. Rename it in the Neon console when convenient. |
| Railway project `benefit-and-tax-rules` | Railway | Only a display name. The service is already `rules-jawn-api`. |
| SonarCloud project key `Nash0984_benefit-and-tax-rules` | `.replit`, `scripts/read-sonar-report.mjs` | A project key does not follow a repository rename. |
| `origin.repository` in rule files and `screening-tool/` | `rules/` (70 files) | Provenance written when the rule was made. Rewriting it changes the record hashes in every release. |
