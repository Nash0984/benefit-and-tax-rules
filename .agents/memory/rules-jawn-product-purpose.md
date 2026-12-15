---
name: Rules Jawn product purpose
description: The product owner's direction for the role of Rules Jawn across JAWN products.
---

Rules Jawn is the shared rules registry and engine for all JAWN products. It owns policy logic and outcomes expressed in shared rules; consuming apps collect/map facts and present the results rather than reimplementing eligibility or figures. Any cross-rule decision must be represented and evaluated through shared rules, not composed as private policy logic in each app. Microsimulation is one part of this platform, not its full product purpose. Rule-check scripts validate the corpus and engine behavior; they are not the runtime eligibility workflow. JAWN products should use the same Rules Jawn engine contract and semantics for rule evaluation.

**Why:** The product owner clarified that Rules Jawn is meant to power the JAWN products as a shared rules registry and engine, rejected framing the project as a standalone screener or microsimulation tool, and distinguished rule checks from shared runtime evaluation. The current product contract also assigns policy decisions and figures to the platform, not its consuming apps.

**How to apply:** Keep product decisions centered on Rules Jawn as the shared platform. Treat CI checks as validation only; trace runtime eligibility through shared root rules and their dependencies. Check that each consumer interface can invoke the needed root without recreating policy logic. Do not narrow its scope or remove or demote capabilities solely because they support different JAWN products.
