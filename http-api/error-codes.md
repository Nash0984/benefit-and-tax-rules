# Error codes of the HTTP API

Every error answer is JSON in this shape. Branch on `code`, never on `message`. `docs_url` links to the paragraph below.

```json
{ "error": { "code": "bad_day", "message": "day must be a date written YYYY-MM-DD.", "docs_url": "https://github.com/Nash0984/rules-jawn/blob/main/http-api/error-codes.md#bad_day" } }
```

## ambiguous_version
Status 404. Two active versions of a rule cover that day, so the service will not choose between them. This is a fault in the rule, not in the request.

## asset_unavailable
Status 500. The public page's files could not be read (the published Worker only). Retry later.

## authentication_required
Status 401. Send a valid server-issued Bearer token in the `Authorization` header to call policy authoring endpoints.

## backend_authentication_required
Status 401. The HTTP API requires the Worker-to-backend shared secret when configured. `compute-only` mode cannot start without it. Send a valid `X-Rules-Worker-Secret` header from the Cloudflare Worker; `/healthz` does not require it.

## rate_limit_exceeded
Status 429. The per-client compute request limit was exceeded. Wait the number of seconds in `Retry-After` before retrying. The default is 30 requests per 60 seconds; configure it with `COMPUTE_RATE_LIMIT_POINTS` and `COMPUTE_RATE_LIMIT_WINDOW_SECONDS`.

## authoring_not_configured
Status 503. Policy authoring endpoints are disabled until `RULES_AUTHORING_TOKENS` is configured on the server.

## bad_actor
Status 400. `actor` or `author` must include a non-empty staff `id`, `name`, and designated `role`.

## bad_body
Status 400. The body of an evaluate request must be a JSON object, not `null`, a list or a string.

## bad_channel
Status 400. `channel` must be `staging` or `production` on a published API route.

## bad_claims
Status 400. `claims` on `POST /v1/verify-explanation` must be a non-empty object using only supported structured claim fields (`value`, `eligible`, `outcomeText`, `citations`, `denialFacts`, `counterfactuals`) with valid types.

## bad_verification
Status 400. `verify` must be `true` or `false`.

## bad_jurisdiction
Status 400. `jurisdiction` must be a non-empty ID or explicit alias; URL path aliases must be properly encoded.

## jurisdiction_hierarchy_unavailable
Status 503. One of the selected releases does not contain a valid saved jurisdiction parent map, so the API cannot compare locality relationships.

## bad_program
Status 400. `program` must be a non-empty program code.

## bad_projection
Status 400. The eligibility projection request has an invalid rule/program target, date window (`from`/`to`), `interval`, `factChanges`, `sensitivityFact`, or exceeds the checkpoint/horizon limits.

## bad_proposal
Status 400. The policy authoring change request is missing required fields or has an invalid change type, decision table, or legal citation.

## bad_day
Status 400. `on` must be a real date written YYYY-MM-DD.

## bad_expected_manifest
Status 400. `expectedManifestSha256` must be a 64-character lowercase SHA-256 digest.

## bad_explanation
Status 400. `explanation` must be a string.

## bad_fact
Status 400. `fact` must be a non-empty fact name string.

## bad_facts
Status 400. `facts` must be an object of fact names and values.

## bad_fact_verification
Status 400. `factVerification` must map non-empty fact names to objects with `status` set to `verified`, `self_attested`, or `pending_verification`, optional non-empty `source`/`documentType`, and optional valid `YYYY-MM-DD` `verifiedAt`.

## bad_json
Status 400. The body is not valid JSON.

## bad_limit
Status 400. `limit` must be a whole number from 1 to 200.

## bad_offset
Status 400. `offset` must be a whole number of 0 or more.

## bad_overrides
Status 400. `overrides` must be an object mapping rule ids to replacement values or logic.

## bad_prefixes
Status 400. `prefixes` must be the starts of rule ids, 3 characters or more each, separated by commas (published releases only).

## bad_quoted_excerpts
Status 400. `quotedExcerpts` must be an array of strings.

## bad_roots
Status 400. `roots` must be rule ids separated by commas (published releases only).

## bad_roster
Status 400. `roster` must be an object with a non-empty `members` array of valid person records (and valid `unitId`/`memberId` references if provided).

## bad_rule
Status 400. `rule` must be an object with the rule `id` and its `facts`, such as `{ "id": "...", "facts": {}, "on": "2026-03-01" }`.

## bad_simulation
Status 400. The microsimulation request has invalid rules, households, income range, step size, or limits.

## bad_since
Status 400. `since` must be the 40 hex digit commit of a published release (the changes route of a published release).

## bad_view
Status 400. `view` must be `running` or `full` (published releases only).

## body_too_large
Status 413. The body is over 65,536 bytes.

## compute_backend_not_configured
Status 503. The Cloudflare Worker does not have `COMPUTE_BACKEND_ORIGIN` configured for compute and authoring routes.

## empty_release_channel
Status 404. The named release channel does not currently point to a published release.

## engine_types_unavailable
Status 404. The requested historical release was published before `engine.d.ts` TypeScript declarations were stored (published releases only).

## insufficient_approval_level
Status 403. The staff member's designated role level is below the authority level required for this review or approval step.

## internal
Status 500. Something broke inside the service. Retry later; the fault is not in the request.

## invalid_transition
Status 409. The change request is not in a lifecycle state that allows this transition.

## method_not_allowed
Status 405. The route exists but not for this method. The `Allow` header lists the methods it takes.

## no_active_version
Status 409. The rule has no active version available to retire.

## no_release_published
Status 503. No release of the rules has been published yet (published releases only).

## no_roots
Status 400. A pack request needs `roots`, `prefixes` or both (published releases only).

## no_version_in_force
Status 404. The rule has no version in force on that day. `POST /v1/roster/evaluate` does not answer with this code: a program or rule with no version for the day gets the status `no_figures_for_day` and a `message`, and the others keep their answers.

## not_configured
Status 503. The service has no database login set (published releases only).

## not_found
Status 404. No such route. `GET /v1` lists the routes.

## not_ready
Status 503. The rule library is not loaded yet.

## rule_already_exists
Status 409. A rule with that id already exists; submit an amendment change request instead of creating a duplicate.

## rule_refused
Status 422. The rule could not run on those facts: a fact is missing or of the wrong type.

## rules_release_mismatch
Status 409. The service's active rule records do not match `expectedManifestSha256`; submit against the matching release instead.

## separation_of_duties_violation
Status 403. Separation of duties (NIST SP 800-53 AC-5) prohibits the same person from authoring, reviewing, or granting final approval on the same policy change.

## too_many_prefixes
Status 400. Send at most 20 `prefixes` (published releases only).

## too_many_roots
Status 400. Send at most 300 `roots` (published releases only).

## unknown_release
Status 404. No published release has that commit.

## unknown_jurisdiction
Status 404. No jurisdiction ID or explicit alias matches the supplied value.

## unknown_program
Status 404. No program has the supplied ID.

## unknown_proposal
Status 404. No policy authoring change request has that id.

## unknown_rule
Status 404. No rule has that id.

## verification_not_accepted
Status 400. `POST /v1/verify-explanation` solves the rule itself and does not accept a `verification` result from the caller. Send `rule: { id, facts, on }` instead.

## unsupported_media_type
Status 415. Send the body as `application/json`.

## validation_failed
Status 422. Automated pre-flight verification (schema, effective dates, governance, or worked examples) failed.

# Conditional requests

Every successful `GET` answer carries an `ETag`. Send it back in `If-None-Match`; while the answer is unchanged the service replies `304` with no body. Weak tags and `*` match. Errors and `POST` answers carry no `ETag`.
