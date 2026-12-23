---
name: Non-MAGI Medicaid routing
description: Keeps state non-MAGI Medicaid pathways separate from MAGI and adult community-engagement screening.
---

For California, Pennsylvania, and Virginia, non-MAGI Medicaid routes use explicit verified facts for coverage-group fit, the applicable income or spenddown test, resources, long-term-care level of care when relevant, and other eligibility conditions. Do not treat a MAGI-only result as a non-MAGI denial, and do not apply expansion-adult community engagement to a non-MAGI route.

**Why:** The product owner chose verified results as explicit inputs because the states' non-MAGI financial and eligibility rules differ and calculating them is broader than routing applicants to the right group.

**How to apply:** When extending these state pathways, preserve the selected-group branch and missing-fact behavior. Add calculations only with separate state-specific authority and confirmed formulas.
