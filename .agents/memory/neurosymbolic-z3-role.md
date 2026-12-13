---
name: Neurosymbolic Z3 Runtime Role
description: Z3 is the runtime symbolic layer of a neurosymbolic AI rules engine, not only a publish-time linter.
---

Z3 in this repository is intended to serve both publish-time verification and the runtime symbolic layer of a neurosymbolic AI architecture: compiling rule-record/1 closures to SMT-LIB 2, proving uniqueness of eligibility results, producing minimal unsat-core denial explanations and symbolic counterfactuals, cross-checking deterministic JS evaluation, and gating AI-generated explanations against verified proof digests and SHA-256 attested verbatim legal quotes.

**Why:** The owner explicitly corrected scoping Z3 only to publish-time code checking, consistent with JAWN's ADR-001 (Neuro-Symbolic Three-Layer Architecture), ADR-004 (Z3 Proof Trail), qc_platform's live Z3 solver, and partner-change-reporting's proof-attested explanation gate.

**How to apply:** Whenever designing or extending rule evaluation, API routes, MCP tools, or microsimulation in this repository, treat Z3 as a first-class runtime symbolic reasoning and AI-grounding layer alongside publish-time validation.
