#!/usr/bin/env node
// Read-only SonarQube / SonarQube Cloud report reader.
// Reads credentials exclusively from environment variables (SONAR_TOKEN, SONAR_HOST_URL, SONAR_ORGANIZATION, SONAR_PROJECT_KEY).

const token = process.env.SONAR_TOKEN;
let host = process.env.SONAR_HOST_URL || 'https://sonarqube.us';
while (host.endsWith('/')) host = host.slice(0, -1);
const organization = process.env.SONAR_ORGANIZATION || 'nash0984';
const projectKey = process.env.SONAR_PROJECT_KEY || 'Nash0984_benefit-and-tax-rules';

if (!/^[A-Za-z0-9_.:-]+$/.test(projectKey) || !/^[A-Za-z0-9_.:-]+$/.test(organization)) {
  console.error('Invalid SONAR_PROJECT_KEY or SONAR_ORGANIZATION format.');
  process.exit(1);
}

const clean = (value) => String(value ?? '').replace(/[\r\n\t]+/g, ' ');
const headers = token ? { Authorization: `Bearer ${token}` } : {};

async function getJson(path) {
  const response = await fetch(`${host}${path}`, { headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const authHint = !token && (response.status === 401 || response.status === 403)
      ? ' Set SONAR_TOKEN if this SonarQube project is private.'
      : '';
    throw new Error(`SonarQube API ${response.status} on ${path}: ${JSON.stringify(body.errors || body)}${authHint}`);
  }
  return body;
}

const keyParam = encodeURIComponent(projectKey);
const orgParam = encodeURIComponent(organization);

const [qualityGate, measures, issues, hotspots] = await Promise.all([
  getJson(`/api/qualitygates/project_status?projectKey=${keyParam}`),
  getJson(`/api/measures/component?component=${keyParam}&metricKeys=alert_status,bugs,vulnerabilities,security_hotspots,code_smells,duplicated_lines_density,ncloc,reliability_rating,security_rating,sqale_rating`),
  getJson(`/api/issues/search?organization=${orgParam}&componentKeys=${keyParam}&resolved=false&ps=100`),
  getJson(`/api/hotspots/search?projectKey=${keyParam}&status=TO_REVIEW&ps=100`),
]);

const metricMap = Object.fromEntries((measures.component?.measures ?? []).map((m) => [m.metric, m.value]));
console.log(`Project: ${clean(projectKey)} (${clean(host)}, org: ${clean(organization)})`);
console.log(`Quality Gate: ${clean(qualityGate.projectStatus?.status ?? 'UNKNOWN')}`);
for (const cond of qualityGate.projectStatus?.conditions ?? []) {
  console.log(`  - ${clean(cond.metricKey)}: ${clean(cond.status)} (actual=${clean(cond.actualValue)}, threshold=${clean(cond.errorThreshold)})`);
}
console.log(
  `Measures: bugs=${clean(metricMap.bugs ?? 0)}, vulnerabilities=${clean(metricMap.vulnerabilities ?? 0)}, `
  + `code_smells=${clean(metricMap.code_smells ?? 0)}, hotspots=${clean(metricMap.security_hotspots ?? 0)}, `
  + `duplication=${clean(metricMap.duplicated_lines_density ?? 0)}%, ncloc=${clean(metricMap.ncloc ?? 0)}`,
);
console.log(`Open issues: ${Number(issues.total ?? 0)}`);
for (const issue of issues.issues ?? []) {
  const file = clean((issue.component || '').replace(`${projectKey}:`, ''));
  console.log(`  [${clean(issue.type)}/${clean(issue.severity)}] ${file}:${clean(issue.line ?? '?')} (${clean(issue.rule)}) - ${clean(issue.message)}`);
}
const hotspotList = Array.isArray(hotspots.hotspots) ? hotspots.hotspots : [];
if (hotspotList.length > 0) {
  console.log(`Security hotspots to review: ${Number(hotspotList.length)}`);
  for (const hs of hotspotList) {
    const file = clean((hs.component || '').replace(`${projectKey}:`, ''));
    console.log(`  [${clean(hs.vulnerabilityProbability)}] ${file}:${clean(hs.line ?? '?')} - ${clean(hs.message)}`);
  }
}
