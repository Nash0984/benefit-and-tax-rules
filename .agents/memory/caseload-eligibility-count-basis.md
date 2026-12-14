---
name: Caseload eligibility count basis
description: Product decision defining aggregate newly eligible and newly ineligible counts in mixed-rule simulations.
---

Aggregate newly eligible and newly ineligible counts use an any-selected-rule definition. A true explicit eligibility result, positive benefit amount, or nonzero tax result can make a household aggregate-eligible. This count is a transition across the selected rule set, not an agency determination. Fiscal totals continue to add benefits and subtract taxes.

**Why:** The product owner confirmed that all selected rules, including tax rules, define aggregate eligibility counts.

**How to apply:** Preserve this definition when changing microsimulation aggregation, tests, or the labeling of caseload results. Keep fiscal accounting separate from these transition counts.
