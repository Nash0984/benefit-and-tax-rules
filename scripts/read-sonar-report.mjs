#!/usr/bin/env node
// Read-only SonarQube / SonarQube Cloud report reader.
// Reads credentials exclusively from environment variables (SONAR_TOKEN, SONAR_HOST_URL, SONAR_ORGANIZATION, SONAR_PROJECT_KEY).

const token = process.env.SONAR_TOKEN;
let host = process.env.SONAR_HOST_URL || 'https://sonarqube.us';
while (host.endsWith('/')) host = host.slice(0, -1);
const organization = process.env.SONAR_ORGANIZATION || 'nash0984';
const projectKey = process.argv[2] || process.env.SONAR_PROJECT_KEY || 'Nash0984_benefit-and-tax-rules';

if (!token) {
  console.error('SONAR_TOKEN is not set. Add it to Replit Secrets before running this script.');
  process.exit(1);
}

const headers = { Authorization: `Bearer ${token}` };

async function getJson(path) {
  const response = await fetch(`${host}${path}`, { headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`SonarQube API ${response.status} on ${path}: ${JSON.stringify(body.errors || body)}`);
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
console.log(`Project: ${projectKey} (${host}, org: ${organization})`);
console.log(`Quality Gate: ${qualityGate.projectStatus?.status ?? 'UNKNOWN'}`);
for (const cond of qualityGate.projectStatus?.conditions ?? []) {
  console.log(`  - ${cond.metricKey}: ${cond.status} (actual=${cond.actualValue}, threshold=${cond.errorThreshold})`);
}
console.log(
  `Measures: bugs=${metricMap.bugs ?? 0}, vulnerabilities=${metricMap.vulnerabilities ?? 0}, `
  + `code_smells=${metricMap.code_smells ?? 0}, hotspots=${metricMap.security_hotspots ?? 0}, `
  + `duplication=${metricMap.duplicated_lines_density ?? 0}%, ncloc=${metricMap.ncloc ?? 0}`,
);
console.log(`Open issues: ${issues.total ?? 0}`);
for (const issue of issues.issues ?? []) {
  const file = (issue.component || '').replace(`${projectKey}:`, '');
  console.log(`  [${issue.type}/${issue.severity}] ${file}:${issue.line ?? '?'} (${issue.rule}) — ${issue.message}`);
}
const hotspotList = hotspots.hotspots ?? [];
if (hotspotList.length > 0) {
  console.log(`Security hotspots to review: ${hotspotList.length}`);
  for (const hs of hotspotList) {
    const file = (hs.component || '').replace(`${projectKey}:`, '');
    console.log(`  [${hs.vulnerabilityProbability}] ${file}:${hs.line ?? '?'} — ${hs.message}`);
  }
}
