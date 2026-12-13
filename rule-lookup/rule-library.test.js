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
  for (const name of ['programs.json', 'jurisdictions.json', 'facts.json']) copyFileSync(join(ROOT, 'catalogs', name), join(dir, 'catalogs', name));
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
