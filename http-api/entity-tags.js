// Entity tags for GET answers, shared by http-api/server.js and http-api-worker/answer-requests.js.
// A tag is the first 32 hex digits of the SHA-256 of the answer's body, in quotes, so it changes exactly when the body does.
// A caller that sends the tag back in If-None-Match gets 304 with no body while the answer is unchanged.

export const entityTag = (sha256Hex) => `"${sha256Hex.slice(0, 32)}"`;

/** True when an If-None-Match header names `tag`. A weak tag (W/"...") matches, and * matches any answer, as RFC 9110 says for GET. */
export function sameEntity(ifNoneMatch, tag) {
  if (typeof ifNoneMatch !== 'string' || ifNoneMatch.trim() === '') return false;
  if (ifNoneMatch.trim() === '*') return true;
  return ifNoneMatch.split(',').some((item) => item.trim().replace(/^W\//u, '') === tag);
}
