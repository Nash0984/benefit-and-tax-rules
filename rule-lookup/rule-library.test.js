import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, loadRuleService, watchRuleService, ServiceError } from './rule-library.js';

const service = loadRuleService();
const CONST = 'snap.exp.issue-days'; // a federal parameter: 7 days
const TEST = 'snap-abawd-medically-unfit-exception'; // a test on three facts
const FACTS = { receivesDisabilityBenefits: true, obviouslyUnfitPerStateAgency: false, hasMedicalPersonnelStatementOfUnfitness: false };

test('rule library: the release counts every rule once', () => {
  const release = service.release();
  assert.ok(release.rules > 6000 && release.versions >= release.rules);
  assert.equal(release.facts, service.listFacts().length);
});

test('rule library: search filters by program, jurisdiction and words, and pages', () => {
  const page = service.searchRules({ program: 'snap', jurisdiction: 'US', q: 'medically unfit', limit: 2 });
  assert.ok(page.total >= 1 && page.rules.length <= 2);
  assert.ok(page.rules.every((r) => r.program === 'snap' && r.jurisdiction === 'US'));
  assert.equal(service.searchRules({ q: 'zzzz-no-such-words' }).total, 0);
  assert.throws(() => service.searchRules({ limit: 0 }), ServiceError);
  assert.throws(() => service.searchRules({ limit: 500 }), ServiceError);
  assert.throws(() => service.searchRules({ offset: -1 }), ServiceError);
});

test('rule library: get_rule returns the whole record and the version in force', () => {
  const got = service.getRule({ id: CONST, on: '2026-12-12' });
  assert.equal(got.rule.id, CONST);
  assert.equal(got.inForceVersion, 0);
  assert.ok(got.rule.versions[0].legal_basis.length > 0);
  assert.equal(service.getRule({ id: CONST, on: '1900-01-01' }).inForceVersion, null);
});

test('rule library: evaluate runs the engine and matches a rule\'s own worked example', () => {
  assert.equal(service.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 7);
  const result = service.evaluateRule({ id: TEST, facts: FACTS, on: '2026-12-11' });
  assert.equal(result.value, true);
  assert.equal(result.unit, 'bool');
  assert.ok(result.notice.includes('facts you send'));
  assert.ok(result.explanation.sources.length > 0, 'the explanation cites at least one source');
});

test('program decisions: every catalog pair is listed and unsupported pairs stay explicit', () => {
  const decisions = service.listProgramDecisions();
  assert.equal(decisions.length, service.listPrograms().length * service.listJurisdictions().length);
  assert.equal(new Set(decisions.map(({ program, jurisdiction }) => `${program}\u0000${jurisdiction}`)).size, decisions.length);
  assert.equal(decisions.filter((entry) => entry.status === 'partial').length, 7);
  assert.ok(decisions.filter((entry) => entry.status === 'unsupported').every((entry) => entry.ruleId === null && entry.limitations.length === 0));
  assert.deepEqual(service.getProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'uNiTeD sTaTeS' }), {
    program: 'child-care-assistance-ccdf',
    jurisdiction: 'US',
    status: 'partial',
    ruleId: 'fr-us-ccdf-overall-eligible-gate',
    limitations: ['Federal gate only; state-specific income limits and other state-plan requirements are not evaluated.'],
  });
  assert.equal(service.getProgramDecision({ program: 'snap', jurisdiction: 'California' }).status, 'unsupported');
  assert.equal(service.getProgramDecision({ program: 'snap', jurisdiction: 'nyc' }).jurisdiction, 'NYC');
  assert.throws(() => service.getProgramDecision({ program: 'snap', jurisdiction: 'Atlantis' }), { status: 404, code: 'unknown_jurisdiction' });
});

test('program decisions: partial results carry missing facts, trace, release, sources, and explicit limits', () => {
  const missing = service.evaluateProgramDecision({
    program: 'child-care-assistance-ccdf', jurisdiction: 'U.S.', on: '2026-12-15',
  });
  assert.equal(missing.status, 'needs_facts');
  assert.equal(missing.decisionStatus, 'partial');
  assert.equal(missing.coverage, 'partial');
  assert.equal(missing.result, null);
  assert.deepEqual(missing.requiredFacts, ['child_age_years', 'grossIncomeCents', 'has_qualifying_activity', 'smi85PctCents']);
  assert.deepEqual(missing.trace, []);
  assert.equal(missing.effectiveDate, '2025-10-01');
  assert.ok(missing.release.version);
  assert.ok(missing.legalSources.some((source) => source.citation.includes('45 CFR § 98.20')));
  assert.match(missing.notice, /not an official agency determination/u);

  const resolved = service.evaluateProgramDecision({
    program: 'child-care-assistance-ccdf',
    jurisdiction: 'united states',
    on: '2026-12-15',
    facts: { child_age_years: 10, grossIncomeCents: 150000, smi85PctCents: 200000, has_qualifying_activity: true },
  });
  assert.equal(resolved.status, 'resolved');
  assert.deepEqual(resolved.result, { value: true, unit: 'bool', period: 'none' });
  assert.deepEqual(resolved.requiredFacts, []);
  assert.equal(resolved.trace[0].id, resolved.ruleId);
  assert.ok(resolved.legalSources.length > 0);

  const unsupported = service.evaluateProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'CA', on: '2026-12-15' });
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(unsupported.result, null);
  assert.equal(unsupported.effectiveDate, null);
  assert.deepEqual(unsupported.trace, []);
  assert.throws(
    () => service.evaluateProgramDecision({ program: 'child-care-assistance-ccdf', jurisdiction: 'CA', on: '2026-12-15', facts: [] }),
    { status: 400, code: 'bad_facts' },
  );
});

test('rule library: bad ids, days, facts and missing facts are refused with a reason', () => {
  assert.throws(() => service.getRule({ id: 'no.such.rule' }), { status: 404, code: 'unknown_rule' });
  assert.throws(() => service.getRule({ id: CONST, on: '2026-13-45' }), { status: 400, code: 'bad_day' });
  assert.throws(() => service.getRule({ id: CONST, on: 'tomorrow' }), { status: 400, code: 'bad_day' });
  assert.throws(() => service.evaluateRule({ id: TEST, facts: [], on: '2026-12-11' }), { status: 400, code: 'bad_facts' });
  assert.throws(() => service.evaluateRule({ id: TEST, facts: {}, on: '2026-12-11' }), { status: 422, code: 'rule_refused' });
  assert.throws(() => service.evaluateRule({ id: CONST, on: '1900-01-01' }), { status: 422, code: 'rule_refused' });
  assert.throws(() => service.explainRule({ id: CONST, on: '1900-01-01' }), { status: 404, code: 'no_version_in_force' });
});

test('rule library: watchRuleService reloads edits, survives invalid JSON, and leaves loadRuleService static', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-watch-'));
  mkdirSync(join(dir, 'catalogs'), { recursive: true });
  mkdirSync(join(dir, 'rules', 'US', 'snap'), { recursive: true });
  copyFileSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  for (const name of ['programs.json', 'jurisdictions.json', 'facts.json', 'jurisdiction-aliases.json']) copyFileSync(join(ROOT, 'catalogs', name), join(dir, 'catalogs', name));
  writeFileSync(join(dir, 'catalogs', 'decision-rules.json'), '{"format":"program-decisions/1","decisions":[]}\n');
  const rulePath = join(dir, 'rules', 'US', 'snap', 'snap-exp-issue-days.json');
  copyFileSync(join(ROOT, 'rules', 'US', 'snap', 'snap-exp-issue-days.json'), rulePath);

  const staticService = loadRuleService({ root: dir });
  let waitEvent;
  const nextEvent = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timed out waiting for rule reload event')), 5000);
    waitEvent = (kind, payload) => { clearTimeout(t); waitEvent = null; resolve({ kind, payload }); };
  });
  const watched = watchRuleService({
    root: dir,
    debounceMs: 25,
    onReload: (release) => waitEvent?.('reload', release),
    onError: (error) => waitEvent?.('error', error),
  });

  try {
    assert.equal(watched.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 7);

    const edited = JSON.parse(readFileSync(rulePath, 'utf8'));
    edited.versions[0].value = 14;
    let pending = nextEvent();
    writeFileSync(rulePath, `${JSON.stringify(edited, null, 2)}\n`);
    assert.equal((await pending).kind, 'reload');
    assert.equal(watched.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 14);
    assert.equal(staticService.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 7);

    // Invalid JSON keeps serving the last valid snapshot instead of crashing.
    pending = nextEvent();
    writeFileSync(rulePath, '{ not valid json');
    assert.equal((await pending).kind, 'error');
    assert.equal(watched.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 14);

    // Recover once valid JSON is written again.
    edited.versions[0].value = 21;
    pending = nextEvent();
    writeFileSync(rulePath, `${JSON.stringify(edited, null, 2)}\n`);
    assert.equal((await pending).kind, 'reload');
    assert.equal(watched.evaluateRule({ id: CONST, on: '2026-12-12' }).value, 21);
  } finally {
    watched.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
