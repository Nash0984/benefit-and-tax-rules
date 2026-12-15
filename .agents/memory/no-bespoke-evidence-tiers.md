---
name: Standard Rules-as-Code lifecycle instead of bespoke tiers
description: Retire the bespoke 0–3 evidence.tier system; govern runtime inclusion with lifecycle status + effective dates and attach standard legal_basis citations.
---

Do not use a bespoke 0–3 numeric `evidence.tier` system in Rules Jawn. Follow standard Rules-as-Code practice (OpenFisca, PolicyEngine, Catala, OASIS LegalRuleML):
- Runtime inclusion is governed solely by lifecycle `status` (`active`, `draft`, `retired`) and `effective` dates (`from` / `to`).
- Provenance is carried by standard `legal_basis` legal citations (citation, URL, optional locator/excerpt/authority role), without verbatim-quote or SHA-256 hash exclusion gates.

**Why:** The bespoke 0–3 tier system was unused in practice (7,648 of 7,650 live versions sat at tier 0) yet repeatedly caused agents to sideline valid cited rules into excluded tiers and trigger rework.

**How to apply:** When updating schemas, validators, docs, or UI in Rules Jawn, remove `evidence.tier` and quote-hash approval gates rather than reintroducing numeric evidence tiers.
