---
name: Neurosymbolic Z3 Runtime Role
description: Z3 is the runtime symbolic layer of a neurosymbolic AI rules engine, not only a publish-time linter.
---

Z3 in this repository is intended to serve both publish-time verification and the runtime symbolic layer of a neurosymbolic AI architecture: compiling rule-record/1 closures to SMT-LIB 2, proving uniqueness of eligibility results, producing minimal unsat-core denial explanations and symbolic counterfactuals, cross-checking deterministic JS evaluation, and gating AI-generated explanations on a Z3 result the server recomputes itself, with SHA-256 attested verbatim legal quotes (no separate checker reads a proof, so results say proofChecked: false).

**Why:** The owner explicitly corrected scoping Z3 only to publish-time code checking, consistent with JAWN's ADR-001 (Neuro-Symbolic Three-Layer Architecture), ADR-004 (Z3 Proof Trail), qc_platform's live Z3 solver, and partner-change-reporting's proof-attested explanation gate.

**How to apply:** Whenever designing or extending rule evaluation, API routes, MCP tools, or microsimulation in this repository, treat Z3 as a first-class runtime symbolic reasoning and AI-grounding layer alongside publish-time validation.

The user wants one supported rule-calculation route and flow, with Z3 verification as a feature that can be switched on or off inside it; callers should not need to choose between separate calculation and verification routes. A solver may run in separate infrastructure, but that is an implementation detail, not a separate user-facing feature or route.

**Why:** The user explicitly repeated that Z3 should be wired into one route with its functionality toggleable, rather than treated as a separate thing, and clarified that a backend service does not make the supported check a separate feature.

**How to apply:** When changing rule calculation APIs or browser controls, keep ordinary evaluation and optional Z3 checking within one documented calculation path. A server-side solver may be an internal backend, but callers must not need a separate verification route. Make availability, disagreement, unsupported-rule, and timeout outcomes explicit; do not silently imply that a check ran.
