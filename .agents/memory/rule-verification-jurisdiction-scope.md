---
name: Rule-verification jurisdiction scope
description: How shared-rule explanation checks determine whether a rule falls within an agency's jurisdiction.
---

Rule-verification jurisdiction checks must use the pinned jurisdiction hierarchy. Accept rules issued by ancestors of the agency scope (such as federal rules), as well as local descendants within that scope; reject rules on unrelated branches.

**Why:** Local jurisdictions use their own codes, such as PHL and NYC, and their parent-state relationships are defined by the jurisdiction graph rather than by code prefixes.

**How to apply:** When checking whether an agency can verify a shared rule, consult the validated jurisdiction tree in both directions and fail closed if the hierarchy is unavailable or either jurisdiction is unknown.
