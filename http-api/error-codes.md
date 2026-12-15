# Error codes of the HTTP API

Every error answer is JSON in this shape. Branch on `code`, never on `message`. `docs_url` links to the paragraph below.

```json
{ "error": { "code": "bad_day", "message": "day must be a date written YYYY-MM-DD.", "docs_url": "https://github.com/Nash0984/benefit-and-tax-rules/blob/main/http-api/error-codes.md#bad_day" } }
```

## bad_body
Status 400. The body of an evaluate request must be a JSON object, not `null`, a list or a string.

## bad_jurisdiction
Status 400. `jurisdiction` must be a non-empty ID or explicit alias; URL path aliases must be properly encoded.

## bad_program
Status 400. `program` must be a non-empty program code.

## bad_day
Status 400. `on` must be a real date written YYYY-MM-DD.

## bad_explanation
Status 400. `explanation` must be a string.

## bad_fact
Status 400. `fact` must be a non-empty fact name string.

## bad_facts
Status 400. `facts` must be an object of fact names and values.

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

## bad_roots
Status 400. `roots` must be rule ids separated by commas (published releases only).

## bad_simulation
Status 400. The microsimulation request has invalid rules, households, income range, step size, or limits.

## bad_view
Status 400. `view` must be `running` or `full` (published releases only).

## body_too_large
Status 413. The body is over 65,536 bytes.

## internal
Status 500. Something broke inside the service. Retry later; the fault is not in the request.

## method_not_allowed
Status 405. The route exists but not for this method. The `Allow` header lists the methods it takes.

## no_release_published
Status 503. No release of the rules has been published yet (published releases only).

## no_roots
Status 400. A pack request needs `roots`, `prefixes` or both (published releases only).

## no_version_in_force
Status 404. The rule has no version in force on that day.

## not_configured
Status 503. The service has no database login set (published releases only).

## not_found
Status 404. No such route. `GET /v1` lists the routes.

## not_ready
Status 503. The rule library is not loaded yet.

## rule_refused
Status 422. The rule could not run on those facts: a fact is missing or of the wrong type.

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

## unknown_rule
Status 404. No rule has that id.

## unsupported_media_type
Status 415. Send the body as `application/json`.

# Conditional requests

Every successful `GET` answer carries an `ETag`. Send it back in `If-None-Match`; while the answer is unchanged the service replies `304` with no body. Weak tags and `*` match. Errors and `POST` answers carry no `ETag`.
