const COMPUTE_ONLY_PATHS = new Set([
  '/healthz',
  '/v1',
  '/v1/openapi.json',
  '/v1/decisions/{program}/{jurisdiction}/evaluate',
  '/v1/decisions/{program}/{jurisdiction}/verify',
  '/v1/roster/evaluate',
  '/v1/rules/{id}/evaluate',
  '/v1/rules/{id}/trace',
  '/v1/rules/{id}/flip-point',
  '/v1/rules/{id}/verify',
  '/v1/verify-explanation',
  '/v1/microsimulation/caseload',
  '/v1/microsimulation/income-sweep',
  '/v1/projections/eligibility',
  '/v1/decisions/{program}/{jurisdiction}/determination',
]);

const RATE_LIMITED_PATHS = new Set([
  '/v1/decisions/{program}/{jurisdiction}/evaluate',
  '/v1/decisions/{program}/{jurisdiction}/verify',
  '/v1/roster/evaluate',
  '/v1/rules/{id}/evaluate',
  '/v1/rules/{id}/trace',
  '/v1/rules/{id}/flip-point',
  '/v1/rules/{id}/verify',
  '/v1/verify-explanation',
  '/v1/microsimulation/caseload',
  '/v1/microsimulation/income-sweep',
  '/v1/projections/eligibility',
  '/v1/decisions/{program}/{jurisdiction}/determination',
]);

const RATE_LIMITED_WORKER_PROXY_PATHS = new Set([
  '/v1/verify-explanation',
  '/v1/microsimulation/caseload',
  '/v1/microsimulation/income-sweep',
  '/v1/projections/eligibility',
  '/v1/decisions/{program}/{jurisdiction}/determination',
]);

export function isComputeOnlyRoute(path) {
  return COMPUTE_ONLY_PATHS.has(path) || path.startsWith('/v1/authoring/');
}

export function isRateLimitedComputeRoute(method, path) {
  return method === 'POST' && RATE_LIMITED_PATHS.has(path);
}

export function isRateLimitedWorkerProxyRoute(method, path) {
  return method === 'POST' && RATE_LIMITED_WORKER_PROXY_PATHS.has(path);
}
