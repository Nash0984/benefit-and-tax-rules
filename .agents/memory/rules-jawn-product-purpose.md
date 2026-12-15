---
name: Rules Jawn product purpose
description: The product owner's direction for the role of Rules Jawn across JAWN products.
---

Rules Jawn is the shared rules registry and engine for all JAWN products. Microsimulation is one part of this platform, not its full product purpose. Rule-check scripts validate the corpus and engine behavior; they are not the runtime eligibility workflow. JAWN products should use the same Rules Jawn engine contract and semantics for rule evaluation.

**Why:** The product owner clarified that Rules Jawn is meant to power the JAWN products as a shared rules registry and engine, rejected framing the project as a standalone screener or microsimulation tool, and distinguished rule checks from shared runtime evaluation.

**How to apply:** Keep product decisions centered on Rules Jawn as the shared platform. Treat CI checks as validation only; trace runtime eligibility through the shared engine and supported product interfaces. Do not narrow its scope or remove or demote capabilities solely because they support different JAWN products.
