---
name: API reason-code standards
description: Standards guidance for documenting machine-readable reason codes in successful API responses.
---

For reason codes embedded in successful API responses, use a stable application-specific vocabulary and document each value in the OpenAPI schema. In OpenAPI 3.1, use `oneOf` with `const`, `title`, and `description` when each enum value needs its own explanation. RFC 9457 Problem Details is for machine-readable details in HTTP error responses, not successful capability metadata.

**Why:** The API's optional-check availability is metadata inside a successful response, while its HTTP errors have a separate contract. Treating the capability reasons as Problem Details would conflate two distinct response types.

**How to apply:** Cover the local HTTP API and published Worker in OpenAPI, and publish matching MCP `outputSchema` descriptions for tools that return verification outcomes. Test the documented values against responses from each interface.
