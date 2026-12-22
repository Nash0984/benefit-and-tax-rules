import { verificationOutcome } from '../rule-lookup/rule-answers.js';
import { WORKER_BACKEND_SECRET_HEADER, WORKER_CLIENT_IP_HEADER } from '../http-api/backend-auth.js';

const DEFAULT_CAPABILITY_TIMEOUT_MS = 1500;
const DEFAULT_SOLVER_TIMEOUT_MS = 12_000;
const MAX_SOLVER_RESPONSE_BYTES = 256 * 1024;
const CAPABILITY_REASON_CODES = new Set([
  'Z3_NOT_CONFIGURED',
  'Z3_RELEASE_MISMATCH',
  'Z3_RUNTIME_UNAVAILABLE',
  'SOLVER_TIMEOUT',
]);
const sameValue = (left, right) => {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left).sort((a, b) => a.localeCompare(b));
  const rightKeys = Object.keys(right).sort((a, b) => a.localeCompare(b));
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index] && sameValue(left[key], right[key]));
};

const unavailable = (calculatedValue, reasonCode = 'SOLVER_UNAVAILABLE', message = 'The configured independent rule check is unavailable.') => verificationOutcome({
  status: 'unresolved',
  reasonCode,
  message,
}, calculatedValue);

function isTimeout(error) {
  return error?.name === 'TimeoutError' || error?.name === 'AbortError';
}

async function readJson(response) {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_SOLVER_RESPONSE_BYTES) throw new Error('Solver response is too large.');
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > MAX_SOLVER_RESPONSE_BYTES) throw new Error('Solver response is too large.');
    return JSON.parse(text);
  }
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_SOLVER_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error('Solver response is too large.');
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return JSON.parse(text);
}

/** Uses the local HTTP API's native Z3 runtime behind the Worker; the public rule path remains /evaluate. */
export function createZ3SolverApi({
  url,
  fetcher = fetch,
  capabilityTimeoutMs = DEFAULT_CAPABILITY_TIMEOUT_MS,
  solverTimeoutMs = DEFAULT_SOLVER_TIMEOUT_MS,
  sharedSecret = null,
} = {}) {
  let endpoint = null;
  let configurationError = false;
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.pathname !== '/' || parsed.username || parsed.password || parsed.search || parsed.hash) {
        configurationError = true;
      } else {
        endpoint = parsed;
      }
    } catch {
      configurationError = true;
    }
  }

  const backendHeaders = (clientAddress, contentType = null) => ({
    accept: 'application/json',
    ...(contentType ? { 'content-type': contentType } : {}),
    ...(sharedSecret ? { [WORKER_BACKEND_SECRET_HEADER]: sharedSecret } : {}),
    ...(typeof clientAddress === 'string' && clientAddress ? { [WORKER_CLIENT_IP_HEADER]: clientAddress } : {}),
  });

  async function inspect({ release, origin, clientAddress }) {
    if (configurationError) {
      return { available: false, reasonCode: 'Z3_RUNTIME_UNAVAILABLE', message: 'The configured rule-check service URL is invalid.' };
    }
    if (!endpoint) {
      return { available: false, reasonCode: 'Z3_NOT_CONFIGURED', message: 'This Worker has no configured rule-check service.' };
    }
    if (endpoint.origin === origin) {
      return { available: false, reasonCode: 'Z3_RUNTIME_UNAVAILABLE', message: 'The rule-check service cannot point back to this Worker.' };
    }
    try {
      const response = await fetcher(new URL('/v1', endpoint), {
        headers: backendHeaders(clientAddress),
        signal: AbortSignal.timeout(capabilityTimeoutMs),
      });
      if (!response.ok) return { available: false, reasonCode: 'Z3_RUNTIME_UNAVAILABLE', message: 'The configured rule-check service did not answer its capability check.' };
      const service = await readJson(response);
      if (!service || typeof service !== 'object' || Array.isArray(service)
        || service.version !== release.version || service.manifestSha256 !== release.manifestSha256) {
        return { available: false, reasonCode: 'Z3_RELEASE_MISMATCH', message: 'The configured rule-check service has a different rules release.' };
      }
      const capability = service.capabilities?.ruleCalculation?.optionalZ3Verification;
      if (capability?.available !== true) {
        const reasonCode = CAPABILITY_REASON_CODES.has(capability?.reasonCode)
          ? capability.reasonCode
          : 'Z3_RUNTIME_UNAVAILABLE';
        return {
          available: false,
          reasonCode,
          message: 'The configured rule-check service does not currently have its solver available.',
        };
      }
      return { available: true };
    } catch (error) {
      return isTimeout(error)
        ? { available: false, reasonCode: 'SOLVER_TIMEOUT', message: 'The configured rule-check service timed out.' }
        : { available: false, reasonCode: 'Z3_RUNTIME_UNAVAILABLE', message: 'The configured rule-check service could not be reached.' };
    }
  }

  return {
    availability: inspect,
    async verifyRule({ id, facts, on, overrides, release, origin, calculatedValue, clientAddress }) {
      const capability = await inspect({ release, origin, clientAddress });
      if (!capability.available) return unavailable(calculatedValue, capability.reasonCode, capability.message);

      let response;
      try {
        response = await fetcher(new URL(`/v1/rules/${encodeURIComponent(id)}/evaluate`, endpoint), {
          method: 'POST',
          headers: backendHeaders(clientAddress, 'application/json'),
          body: JSON.stringify({
            facts,
            on,
            ...(overrides ? { overrides } : {}),
            expectedManifestSha256: release.manifestSha256,
            verify: true,
          }),
          signal: AbortSignal.timeout(solverTimeoutMs),
        });
      } catch (error) {
        return isTimeout(error)
          ? unavailable(calculatedValue, 'SOLVER_TIMEOUT', 'The independent rule check exceeded its time limit.')
          : unavailable(calculatedValue);
      }

      let answer;
      try { answer = await readJson(response); } catch (error) {
        return isTimeout(error)
          ? unavailable(calculatedValue, 'SOLVER_TIMEOUT', 'The independent rule check exceeded its time limit.')
          : unavailable(calculatedValue, 'SOLVER_BAD_OUTPUT', 'The configured rule-check service returned an invalid answer.');
      }
      if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
        return unavailable(calculatedValue, 'SOLVER_BAD_OUTPUT', 'The configured rule-check service returned an invalid answer.');
      }
      if (!response.ok) {
        if (response.status === 422) {
          return verificationOutcome({
            status: 'unresolved',
            reasonCode: 'RULE_UNSUPPORTED',
            message: answer.error?.message ?? 'The configured rule-check service does not support this rule.',
          }, calculatedValue);
        }
        return unavailable(calculatedValue);
      }

      const raw = answer.verification?.result;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !['resolved', 'unresolved'].includes(raw.status)) {
        const reasonCode = answer.verification?.reasonCode;
        return unavailable(
          calculatedValue,
          reasonCode === 'SOLVER_TIMEOUT' ? reasonCode : 'SOLVER_UNAVAILABLE',
          answer.verification?.message ?? 'The configured rule-check service did not return a solver result.',
        );
      }
      return verificationOutcome({
        ...raw,
        jsAgreement: sameValue(raw.value, calculatedValue),
      }, calculatedValue);
    },
  };
}
