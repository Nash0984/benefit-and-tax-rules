# Rule distribution and architecture comparison

Reviewed 2026-12-17. This document compares Rules Jawn's current design with published examples. It records capabilities and gaps; it does not select or implement a deployment model.

## Rules Jawn today

### Rule and verification model

Each rule record contains its dated versions, effective dates, lifecycle status, legal-basis citations, and symbolic logic. Worked examples are stored with the record. The repository checks the records with JSON Schema, worked-example tests, citation/quote checks, and Z3 solver checks. These checks establish structural and logical properties; they do not establish that the legal interpretation matches the governing authority.

The approach shares recognizable features with:

- **OpenFisca:** dated legislation parameters and executable examples.
- **PolicyEngine:** a reusable calculation model exposed to applications through an API.
- **OPA and GoRules:** rules are packaged for a runtime separately from the application that evaluates them.
- **OECD Rules as Code work:** a shared rules service can support multiple interfaces, but legal source mapping and governance remain essential.

Rules Jawn also keeps legal provenance and rule history in the published record and checks formal logic with a solver. These are design choices in this project, not a claim that another example has the same data model.

### Release and consumer interfaces

The release builder creates an immutable release identified by source commit, with a manifest hash, per-record hashes, and an engine hash. Neon stores the release metadata and rule records. The Cloudflare Worker exposes:

- Unversioned API routes that resolve the `production` pointer by default or a requested channel such as `staging`. These routes may be cached for up to five minutes.
- Exact-release routes keyed by commit, including a manifest, engine, and rule pack. These routes are immutable and may be cached for a year.

The response release identifiers and content hashes support reproducibility and integrity checks. They are not a release-signature system: the repository code reviewed here does not show signed release attestations comparable to OPA's signed-bundle verification.

The live API and exact-release packs allow different consumers to share the same rules. A pack consumer must implement refresh behavior itself; exact-release routes do not automatically update a locally cached pack. In the downstream repositories inspected for the 2026-12-17 evaluation, only one active app had a bundled copy tied to a source commit; others used local or legacy rule stores, or did not yet consume Rules Jawn releases.

The read-only deployment observations later in this document were recorded on 2026-12-17, before the channel implementation. The repository now contains staging and production pointers, a hash-verified promotion command, and Worker channel selection; this code change does not migrate the live database or deploy the Worker.

## Comparison with documented examples

| Example | Documented model | What it demonstrates | Difference or limitation for comparison |
|---|---|---|---|
| [GoRules releases](https://docs.gorules.io/brms/deploy/releases) and [environments](https://docs.gorules.io/brms/deploy/environments) | Immutable release snapshots deployed to environments; an environment serves one release at a time and may require approval. Earlier releases can be redeployed. | An application can target an environment rather than hard-code the release. Staging can validate a candidate; production can then receive the same immutable release; rollback can select an earlier release. | Rules Jawn now has named staging and production pointers and a hash-verified promotion, started by a button on GitHub or a command, but no role-separated approver or automatic rollback process. |
| [Open Policy Agent bundles](https://www.openpolicyagent.org/docs/latest/management-bundles) | A runtime periodically or continuously fetches policy bundles. ETags avoid fetching unchanged content; signatures can verify authenticity and contents; persisted bundles support operation through outages. | Automatic refresh can update locally evaluated rules without redeploying every application. | The bundle documentation does not prescribe the full staging-to-production workflow; release environments are managed around the bundle service. Rules Jawn has immutable packs and content hashes, but no general refresh client or release signature was found. |
| [OpenFisca Web API](https://openfisca.org/doc/openfisca-web-api) and [architecture](https://openfisca.org/doc/architecture) | A hosted Web API exposes computations from a country package; applications can call it without installing the package. Production operators host their own service; demonstration instances are not production guarantees. | A shared calculation API is a proven way for multiple applications to use one rules engine. | OpenFisca separates a generic core from jurisdiction packages. Rules Jawn's published API serves its own shared catalog and records; the APIs are analogous in delivery, not identical in model. |
| [PolicyEngine API v2 architecture](https://www.policyengine.org/us/research/api-v2) and [Household API repository](https://github.com/PolicyEngine/policyengine-household-api) | External applications use hosted calculation APIs. The Household API documents `current` and `frontier` model channels. The v2 article describes a target architecture, not proof that every target component is already in production. | A central API and named model channels can separate default production use from a newer candidate model. | The `current`/`frontier` channels show release selection, but should not be mistaken for evidence of an approval-gated staging process. |
| [MyFriendBen benefits API](https://github.com/Gary-Community-Ventures/benefits-api) | The application calls PolicyEngine for calculations and also has its own application-side rules and backend. | A real benefits product can use a hybrid model: central shared calculations plus product-specific logic. | Not all policy logic necessarily belongs in one central service. |
| [OECD shared Rules as Code utility](https://oecd-opsi.org/innovations/rac-as-shared-utility) | A shared API can serve multiple interfaces, with governance and source-mapping processes around it. | A common rules service can reduce duplication across web, voice, and mobile experiences. | The work identifies governance, legal-source mapping, maintenance, security, privacy, and change management as continuing challenges, not problems solved by the API alone. |
| [NYC Benefits Screening API documentation](https://github.com/CityOfNewYork/screeningapi-docs) | A public API supports screening across city, state, and federal programs and can be used to build screening tools. | A jurisdiction can expose a shared benefits-screening interface for other applications. | The documentation is an API example; it does not establish a general release-channel or staged-promotion model. |

These examples support several established delivery patterns: a live calculation API; local evaluation from fetched policy bundles; and immutable releases promoted through named environments. There is no need to claim that one pattern is universally standard. Which one fits a consumer depends on its availability, latency, privacy, and offline requirements.

## Staging and rollout

Staging mitigates the risk of a candidate rule release changing all production results immediately. The documented GoRules model provides the clearest example: an environment selects one immutable release, deployments may require approval, and a previous release can be redeployed. OPA describes refreshable bundles, integrity checks, and fallback behavior, while leaving the full promotion process to its surrounding deployment system.

In the current repository code, each successful `main` build publishes an immutable release to `staging`. The Worker defaults unversioned routes to `production`; `?channel=staging` selects the candidate for inspection or testing, and `/v1/channels/{channel}` reports each pointer. The `npm run promote-release` command advances production only when the requested commit remains the staging pointer and the supplied manifest SHA-256 matches the database contents. The "Release the approved rules" workflow on GitHub does the same without a commit or hash to copy, after checking that staging holds the latest approved version. The schema trigger records each production-pointer change in append-only history.

This is a data-release channel, not a separate preview Worker: Cloudflare deploys Worker code from `main`, while the production rules pointer remains unchanged until promotion. The versioned database migrations must be applied before the publisher can use the channel tables. The feature does not add a review UI, enforce a second-person approval, provide consumer-side refresh software, or automate rollback. The same immutable release moves from staging to production; the promotion command does not rebuild it.

To return production to earlier rules, revert the change on `main`, let it publish to staging, and release that version; the promotion process accepts only the staging release, and historical retrieval alone does not change production.

## Current evidence and open checks

- The evaluated published release, local repository, Railway API, and live Worker matched by source commit and manifest/engine digests during the read-only evaluation.
- The live Worker was serving the newest release during the 2026-12-17 check. That predates the channel implementation and does not establish that the live database schema or Worker has since been updated.
- Repository documentation contains conflicting operational statements: it describes a Cloudflare Workers Builds pipeline that publishes from `main`, and also says the pipeline is not active until Cloudflare setup is saved. The exact current automation configuration was not independently established by this comparison.
- Hashes detect content differences when the expected manifest is trusted. They do not alone prove who authorized a release; OPA's signed-bundle model is a relevant comparison for publisher authenticity.
- Legal and data-quality findings from the full audit remain material regardless of the delivery pattern: 1,819 input declarations use the placeholder unit `see facts.json`, 34 fact-name collisions exist, 989 rules had only expired active versions as of the audit date, and 86 LIHEAP source URLs were unreachable. Solver and schema passes do not resolve those source and data issues.

## Sources

- OPA bundle management: https://www.openpolicyagent.org/docs/latest/management-bundles
- GoRules releases: https://docs.gorules.io/brms/deploy/releases
- GoRules environments: https://docs.gorules.io/brms/deploy/environments
- GoRules architecture: https://docs.gorules.io/developers/overview/architecture
- OpenFisca Web API: https://openfisca.org/doc/openfisca-web-api
- OpenFisca architecture: https://openfisca.org/doc/architecture
- PolicyEngine API v2 architecture: https://www.policyengine.org/us/research/api-v2
- PolicyEngine Household API: https://github.com/PolicyEngine/policyengine-household-api
- MyFriendBen benefits API: https://github.com/Gary-Community-Ventures/benefits-api
- OECD shared Rules as Code utility: https://oecd-opsi.org/innovations/rac-as-shared-utility
- NYC Benefits Screening API documentation: https://github.com/CityOfNewYork/screeningapi-docs
