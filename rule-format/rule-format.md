# Rule format, version 1 (draft for Graham's review, 2026-12-06)

Every benefit and tax rule is one JSON file that holds the rule's whole dated history, the legal citations (and optional excerpts) behind each version, its logic as a formula a solver can check, and worked examples that prove it. The symbolic rules are the only thing that decides an outcome. AI may draft a rule or read a document, but nothing it drafts takes effect until the Z3 solver checks it, its legal citations and worked examples pass, and a named person approves it.

Each part of the format follows a published pattern, named in the last section, so the design can be pointed to.

## 1. One file per rule, with its whole history

A rule lives under the jurisdiction that issues it, then its program: `rules/<jurisdiction>/<program>/<rule-name>.json`. Federal rules sit under `rules/US/`, such as `rules/US/snap/gross-income-limit-household-of-1.json`, and each jurisdiction's own rules sit under its code, such as `rules/KY/tanf/`. One file per rule keeps every change small and easy to review, the way OpenFisca keeps one file per parameter.

| Field | What it holds |
|---|---|
| `format` | Always `"rule-record/1"`, so a reader knows which version of this spec the file follows |
| `id` | The rule's permanent name, such as `snap.gross-income-limit.household-of-1`. An id is never reused for another purpose, and one file holds it across every jurisdiction folder, because the engine finds a rule by its id alone. A jurisdiction's copy of a rule ends in its code in lower case, such as `snap.state.sua.ca` |
| `former_ids` | Ids the rule had before, kept so old references can be traced. A former id is never another rule's id, never repeats the rule's own `id`, and the field is omitted when empty |
| `title`, `description` | Plain-language name and one or two sentences on what the rule does |
| `statement` | The rule in plain words, as a person would say it: the plain-language form of section 3 |
| `program` | A code from `catalogs/programs.json`, named with the words the regulations use |
| `agency` | The agency that administers the program or issues the rule, such as USDA Food and Nutrition Service or the IRS |
| `jurisdiction` | A code from `catalogs/jurisdictions.json`: `US`, a State or territory, a tribal nation, a county or a city. Each jurisdiction names its parents, so a city rule can sit under a county and a State |
| `kind` | `parameter` (a figure), `test` (a yes or no check), `computation` (a calculated amount), `deadline`, `gate`, `transition`, `permission` or `validation` |
| `unit` | `cents`, `percent`, `count`, `days`, `months`, `bool`, `code`, `text`, `date` or `json` |
| `period` | What one value covers: `month`, `year`, `day` or `none`. A monthly income limit and a yearly credit say so |
| `inputs` | The facts the logic reads, each named in `catalogs/facts.json` with its unit |
| `authority` | Only when this jurisdiction's rule rests on a stated authority: the kind of authority (State option, waiver, demonstration, jurisdiction-only or federal approval), and `replaces` with the id of the rule above it that this rule replaces, when it replaces one. A rule that replaces another must name its authority type |
| `declared_gaps` | Only when two active versions leave days between them: each gap with its `from`, `to` and `reason` |
| `versions` | The dated history (section 2) |
| `tests` | Worked examples (section 5) |
| `origin` | Every place this rule was found before it moved here: repository, commit, file and row |

Top-level keys appear in the standard order listed above (`format`, `id`, `former_ids`, `title`, `description`, `statement`, `program`, `agency`, `jurisdiction`, `kind`, `unit`, `period`, `inputs`, `authority`, `bounded_by`, `limit`, `declared_gaps`, `versions`, `tests`, `origin`), with optional fields omitted when unused. `rule-checks/validate-rule-files.py` enforces this key order, rejects self-referential or empty `former_ids`, and rejects legacy `evidence.tier` fields.

## 2. Each version carries its own law

A rule changes over time. Each change is a new entry in `versions`, and old entries stay, so a case on a past date gets the rule in force then.

| Field | What it holds |
|---|---|
| `effective.from`, `effective.to` | The days the version applies. Versions of one rule never overlap. The newest has no `to` until a newer one is added |
| `status` | `draft`, `active` or `retired`. Only `active` versions decide outcomes |
| `value` or `logic` | The figure, or the formula (section 4) |
| `uprating` | Optional on parameter versions with `value`: `{ index, base_date, rounding_step?, rounding_mode? }`. Projects the parameter forward by `index(day) / index(base_date)` for dates after `effective.to` when no official dated version covers `day`. Any official published version always overrides an uprated projection |
| `legal_basis` | One entry per legal authority that sets, implements, changes, explains or makes an exception to it: `citation`, `role`, `url`, and optional `locator`, `quote`, and `quote_sha256` |
| `legal_status` | Optional. Where the law behind the version stands: `checked_on` (the last day someone looked) and `steps`, in date order. Each step has a `state` (`proposed`, `final`, `challenged` or `stopped`), `on`, `citation` and `url`, with `covers` (`everyone` or `some`) on a `stopped` step and an optional one-sentence `note`. `final` also covers an enacted law, a published agency table and an approved plan; `challenged` is a filed case that has not stopped the rule; `stopped` is a court order that stays, enjoins or vacates it. The last step on or before the day asked is the current one, and an order that is lifted adds a new step. A version with no `legal_status` has not been checked: show it as not recorded yet, never as final. The label never changes an answer, a date or a version's `status`: a lawsuit alone changes nothing, and an order that changes what applies needs a new version too |
| `change` | Who made the change, when, and why. If AI drafted it: `ai_drafted` with the model and a hash of the instructions it was given |

Following standard Rules-as-Code practice (OpenFisca, PolicyEngine, Catala, and OASIS LegalRuleML), runtime inclusion is governed solely by lifecycle `status` (`active`, `draft`, or `retired`) and `effective` dates, paired with at least one valid citation in `legal_basis`. There is no bespoke numeric evidence-tier gate; verbatim quotes are optional, and when both `quote` and `quote_sha256` are supplied, the hash must match the quote text.

## 3. Every rule is neurosymbolic

Every rule, a single figure included, has two forms that must agree:

1. **A plain-language form** that people and AI read: the rule's `statement` in plain words, and each version's quote of the law.
2. **A formal form** that the solver reads: a figure becomes a constant, and a test or computation becomes a formula. Both compile to SMT-LIB for Z3.

The engine is neurosymbolic in the same way. The neural side (AI) reads documents, pulls out facts, drafts new versions and explains results in plain words. The symbolic side (the rules and Z3) is the only part that decides. A result always comes from the formal form, and its explanation always cites the plain-language form and the quote behind it.

## 4. Logic a solver can check

A rule's logic is an expression tree in JSON: facts, numbers, comparisons (`lt`, `le`, `eq`), arithmetic, `and`, `or`, `not`, percentages with stated rounding, and table lookups. This is the format qc_platform's engine already runs, and `rule-engine/rule-book.js` runs it for every app.

Law often states a general rule, then exceptions or stacked deductions. Decision tables declare an explicit OMG DMN `hitPolicy` alongside `cases` (each with `priority`, `when`, `then`, and optional `legal_basis`) and `default`:

- `FIRST` — the highest-priority case whose `when` holds decides (falling back to `default`).
- `UNIQUE` — at most one case may match; both evaluators fail closed if multiple rows match at runtime, and Z3 proves pairwise mutual exclusion across all rows before release.
- `COLLECT` — every matching case fires and its `then` values are combined using `aggregation` (`sum`, `min`, `max`, `count`, or `list`, defaulting to `list`), falling back to `default` when no row matches.

Every formula compiles to SMT-LIB, the standard input language for solvers such as Z3. `rule-checks/check-quotes-and-solver.py` runs these checks before any release:

1. A yes/no formula that reads facts can be true for some facts and false for some facts. A formula that is always true or never true is rejected. A formula that gives a figure, or a yes/no formula that reads no facts, has nothing to prove this way; the check only shows that Z3 can translate all of it.
2. In a `FIRST` decision table, no two cases of the same priority give different answers for the same facts. In a `UNIQUE` table, no facts match two cases. `COLLECT` tables have no such check, because every matching case fires by design.
3. A rule that replaces another (`authority.replaces`) names the kind of authority (`authority.type`), and the replaced rule exists in an ancestor jurisdiction in `catalogs/jurisdiction-hierarchy.json`. The graph supports state and local relationships without guessing from jurisdiction codes. This check does not decide whether the cited authority legally supports the replacement.
4. The active versions of one rule never overlap and leave no undeclared gap. A gap is allowed only when the rule lists it in `declared_gaps` (`from`, `to`, `reason`) exactly as it is: no version applies on those days and the engine refuses to answer. A declaration that matches no gap fails too. Declared gaps print as `NOTE` lines.
5. Runtime program verification walks the pinned jurisdiction graph and reports each selected rule. Matching fact names do not establish precedence: when automatic selection finds rules with the same inputs but different logic, the solver returns `RULE_COMPOSITION_UNDECLARED` instead of choosing one. A caller-selected `ruleIds` list checks only that set and does not establish complete program coverage. The program-decision evaluator follows its registered root and explicit rule references, while its declared coverage still limits what the result claims. A `.v2` identifier has no precedence meaning.

5. A figure with a limit (`bounded_by`) stays within it on every day both apply, also when the limit starts or changes after the figure does.

These proofs are made for the day a version starts, and again for each later day in its period on which a rule it reads starts a new version.

A table or formula that Z3 cannot translate, or that Z3 answers `unknown` for (for example on a timeout), is not skipped: the check reports a problem and exits 1.

## 5. Worked examples inside each rule

Each rule carries `tests`: a name, a date, the facts, and the expected result, such as "household of 1 with $1,729 gross income on 2026-10-01 passes; $1,730 fails". The engine runs every example on every change. This is how OpenFisca tests its rules. An example vouches for the version in force on its date, so each version needs one dated inside its period, and a yes/no rule needs one for each answer. Older rules without them are counted in `rule-checks/rule-coverage-limits.json`, and that count may only fall.

## 6. Where AI fits

1. **AI drafts and reads.** It may draft a new version from the law's text, or pull facts from a case document.
2. **AI never decides.** An outcome comes only from active symbolic rules.
3. **Nothing AI drafts takes effect on its own.** A drafted version stays `draft` until the solver checks pass, its legal citations and worked examples pass, and a named person approves it.
4. **Every outcome explains itself.** A decision lists each rule, version and quote it used, so a reviewer or a hearing officer can trace it to the law.

## 7. Releases

Every merged change is checked by `rule-checks/validate-rule-files.py`. Releases are tagged with Semantic Versioning: a major release when a field changes meaning, a minor release when rules are added or changed, and a patch release for a fixed typo or broken link. Downstream apps should not need a manually copied or hard-coded Git commit to receive routine rule updates. They can call the live API or retrieve an exact immutable release pack and refresh it through their own supported update mechanism. A fixed release remains appropriate for reproducible tests, historical replay, and audit records.

Staging and production promotion are separate from rule-record versioning. Established policy platforms model each environment as serving one immutable release, verify a candidate in staging, then promote that same release to production; rollback selects an earlier release. Rules Jawn works this way: each merge to `main` publishes a release to the `staging` channel, and the `production` channel moves only when the owner runs the GitHub workflow "Release the approved rules" (`.github/workflows/release-the-approved-rules.yml`). The Worker serves either channel and any exact release. A channel never moves back to an older release. See [the distribution comparison](../docs/rule-distribution-and-comparison.md) and the [GoRules release](https://docs.gorules.io/brms/deploy/releases) and [environment](https://docs.gorules.io/brms/deploy/environments) documentation for this established pattern.

## 8. Shared lists

| File | What it holds |
|---|---|
| `catalogs/programs.json` | Every program code, its name as the regulations use it, and its governing law |
| `catalogs/jurisdictions.json` | Every jurisdiction and its parents, starting from qc_platform's list |
| `catalogs/facts.json` | Every fact a rule can read, with its unit and plain-language meaning |
| `rule-format/rule-record.schema.json` | This format as a JSON Schema, so any tool can check a file |

## 9. How each existing source maps into this format

| Source | What changes |
|---|---|
| qc_platform rule files and the website's loaded rules | Same logic. Records with one id become one file, and each old record becomes a version. `source` becomes `legal_basis` and `evidence` |
| OpenFisca-style dated values (jawnarch `lib/policy-parameters`) | Each dated value becomes a version |
| Z3 axioms in TypeScript (jawnarch, JAWNmono1, jawn_the_younger, the policy app's corpus) | The assertion becomes a logic tree. Where it cannot be translated exactly, it stays `draft` with its original text kept for review |
| SQL seeds, constants and tables (policy app, jawnarch, apsllccode, partner change reporting) | Each value becomes a parameter rule, with its quote where the source has one |
| Retired database captures (Helium) | Each row becomes a version marked with its capture as origin |

Duplicates merge into one rule. Where two sources disagree on a value, both stay as versions until the primary source settles it.

## 10. Editing in an app

The rules are white label: every agency that deploys an app starts from the same shared release, with the federal rules and every jurisdiction's rules.

### Role names

Each name below is the one the products already use in code, and means the same real-world job in each:

| Role | Real-world job | Where it is in code today |
|---|---|---|
| `platform_owner` | The operator of the platform and of this shared rule source. Publishes shared rules and decides who else may publish. | `platform_owner` in jawn_the_younger. tax-benefits-policy-system calls it `owner` (only the owner can publish policy). JAWNmono1 and jawnarch have no such role: their `platform_admin` is a cross-jurisdiction IT administrator, which is a different job. |
| `program_admin` | The agency's program director, who oversees policy implementation, rules as code and compliance. Edits and approves the agency's own rule versions, and decides which of the agency's staff may help. | `program_admin` in JAWNmono1, jawnarch and tax-benefits-policy-system |
| Reader | Anyone who reads rules. Needs no sign-in. | Not a role |

Editing a rule is something a `program_admin` allows, not a separate role: `policy_editor` in tax-benefits-policy-system is a way the app presents itself to a person, not an account role, and no other product has it. An author never approves their own change. When a product's name for one of these jobs differs from the table, that product changes its name to match; this file is the reference.

1. **Who can change what.** The `platform_owner` keeps full configuration of everything in every deployment. Each agency also has full configuration of everything in its own deployment, federal rules included. Each agency's `program_admin` decides which of the agency's staff can edit which rules.
2. **An agency's change stays its own.** When an agency changes any rule, the change is saved as a new version in that agency's deployment, with who, when and why. It never changes the shared release or another agency's rules.
3. **Changes to rules from above are shown, never blocked.** If an agency changes a federal rule, or a rule set above its jurisdiction, the checks mark that version as different from the shared release and show the law the shared version cites. The agency decides; the record shows the difference.
4. **Every edit is a form.** Staff fill in the figure, the dates, the quote, the citation and the link. Logic is edited as a table of conditions and results, which the app turns into the logic tree. No one writes code.
5. **The same checks run before approval.** The schema check, legal citation check, solver checks, optional quote hash check, and worked examples run on every draft. A failed check is explained in plain words. A second person, another `program_admin` of the agency, approves before the version takes effect.
6. **Approved changes can come back to the shared release.** The `platform_owner` can send any agency's approved change to this repository as a pull request, so every other agency can take it in its next release.
7. **New releases are the agency's choice.** When a new shared release comes out, the app shows which of the agency's own versions differ from it, and the agency decides when to take it.
8. **Branding stays out of the rules.** Each agency's name, colors and logo live in the app's settings, never in a rule file.

In the database each part is a table: rules, rule versions, legal sources, worked examples, and the change log with who approved each change.

## 11. The published patterns this follows

| Part of the format | Pattern | Where it is published |
|---|---|---|
| Dated values with a legal reference on each value | OpenFisca legislation parameters | https://openfisca.readthedocs.io/en/latest/coding-the-legislation/legislation_parameters.html |
| Worked examples tested on every change | OpenFisca YAML tests | https://openfisca.readthedocs.io/en/latest/coding-the-legislation/writing_yaml_tests.html |
| Logic tied to its paragraph of law; general rule with ranked exceptions | Catala (Inria) | https://arxiv.org/pdf/2103.03198 |
| Exceptions, rules changing over time, jurisdiction and authorship | OASIS LegalRuleML Core Specification 1.0, an OASIS Standard since 2021 | https://www.oasis-open.org/?p=7617 |
| Logic checked by a solver | SMT-LIB, the standard solver language (version 2.7) | https://smt-lib.org/ |
| AI drafts, solver checks, applied to SNAP | University of Maryland study of CalFresh hearings, 2025: the solver matched the judges in 42 of 43 cases | https://arxiv.org/html/2512.12109v2 |
| Machine check of every file | JSON Schema 2020-12 | https://json-schema.org/specification |
| Release numbers | Semantic Versioning 2.0.0 | https://semver.org/ |
| Open, shared rules for benefit eligibility | Beeck Center, Georgetown, 2022 | https://beeckcenter.georgetown.edu/?p=7443 |

No body certifies rules as code. These are the public patterns each part follows.
