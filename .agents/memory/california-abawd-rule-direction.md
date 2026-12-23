---
name: California ABAWD rule direction
description: Distinguishes ABAWD obligation signals from member-level eligibility outcomes.
---

Do not treat `ontology.ca-snap-abawd` as a simple pass/fail eligibility predicate without proving that its direction matches the intended decision. It expresses whether an ABAWD obligation applies; a member-level eligibility result instead needs the ABAWD month count, qualifying work or program activity, and applicable exemptions.

**Why:** Confusing an obligation signal with an eligibility result can invert a household decision. In particular, being subject to the ABAWD rule does not itself mean the member has exhausted the three-month time limit.

**How to apply:** Use `snap.elig.member.abawd-ok` with member-specific facts for an individual result. Apply any county waiver separately, and only aggregate member results when each person is explicitly evaluated.
