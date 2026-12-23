---
name: Rules Jawn distribution patterns
description: User direction and established patterns for releasing shared Rules Jawn policy updates to downstream apps.
---

Do not require downstream JAWN apps to pin a static Git commit for routine policy updates. Compare established, documented delivery models rather than inventing bespoke guidance. Preserve exact release identity for audit and rollback; staging is a risk control before production promotion, not an alternative to automatic updates.

Keep Rules Jawn explanation-verification consumers consistent: identify the active release, fetch the rule from that release, send only declared rule facts and caller-provided quoted excerpts, compare release headers, and report `allowed` separately from the independent-proof check.

**Why:** The user said downstream apps should not be pinned to static commits, asked whether staging mitigates the risk of immediate rule changes, requested durable context, said “No bespoke guidance,” and emphasized that all Rules Jawn consumers should behave consistently.

**How to apply:** When evaluating distribution, compare central APIs, versioned engine/rule packages, automatically refreshed policy bundles, and environment/channel promotion of immutable releases. Cite the reference implementation and distinguish its actual capabilities from proposed practices. For explanation checks, reuse the established consumer contract instead of creating a new request or status model. Do not treat this direction as approval to implement a different release model.

Reference material reviewed:

- OPA bundle management: https://www.openpolicyagent.org/docs/latest/management-bundles — periodic or long polling, ETags, signed bundle verification, and persisted fallback; this page does not specify an end-to-end staging promotion process.
- GoRules releases and environments: https://docs.gorules.io/brms/deploy/releases and https://docs.gorules.io/brms/deploy/environments — immutable snapshots, environments that select one release, approval modes, and re-deploying an earlier release for rollback.
- PolicyEngine Household API: https://github.com/PolicyEngine/policyengine-household-api — external API use and `current`/`frontier` image channels mapped to hosted API model channels.
- OpenFisca Web API: https://openfisca.org/doc/openfisca-web-api — applications can use hosted calculations without locally installing a country package; demonstration services are not production guarantees.
- OECD Rules as Code shared utility: https://oecd-opsi.org/innovations/rac-as-shared-utility — a shared API can support multiple interfaces, with governance, source mapping, maintenance, and change management as key challenges.
