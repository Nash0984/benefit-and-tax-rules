// The checks that rule-format.md section 4 lists must be the checks the code runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { basis, checkRules, hasZ3 } from './solver-test-helper.test.js';

const version = (from, to, value = 1) => ({ effective: { from, ...(to ? { to } : {}) }, status: 'active', value, legal_basis: basis });
const rule = (id, jurisdiction, versions, extra = {}) => ({ format: 'rule-record/1', id, title: id, jurisdiction, unit: 'count', versions, ...extra });

const gapped = (extra = {}) => rule('tmp.gap', 'US', [version('2020-01-01', '2020-12-31'), version('2022-01-01', null, 2)], extra);
const declare = (from, to) => ({ declared_gaps: [{ from, to, reason: 'Figures not yet entered.' }] });

test('an undeclared gap between active versions fails the check', { skip: !hasZ3 }, () => {
  const { status, report } = checkRules([gapped()]);
  assert.equal(status, 1);
  assert.ok(report.problems.some((p) => p.includes('no active version from 2021-01-01 to 2021-12-31')), report.problems.join('\n'));
});

test('a declared gap passes and is listed with its reason', { skip: !hasZ3 }, () => {
  const { status, report } = checkRules([gapped(declare('2021-01-01', '2021-12-31'))]);
  assert.equal(status, 0, report.problems.join('\n'));
  assert.equal(report.gaps.length, 1);
  assert.match(report.gaps[0], /declared: Figures not yet entered\./u);
});

test('a declared gap that does not match the real gap fails the check', { skip: !hasZ3 }, () => {
  const { status, report } = checkRules([gapped(declare('2021-01-01', '2021-06-30'))]);
  assert.equal(status, 1);
  assert.ok(report.problems.some((p) => p.includes('declared_gaps entry 2021-01-01..2021-06-30 matches no gap')), report.problems.join('\n'));
});

test('consecutive versions and overlapping versions are told apart', { skip: !hasZ3 }, () => {
  const ok = checkRules([rule('tmp.ok', 'US', [version('2020-01-01', '2020-12-31'), version('2021-01-01', null, 2)])]);
  assert.equal(ok.status, 0);
  assert.deepEqual(ok.report.gaps, []);
  const overlap = checkRules([rule('tmp.overlap', 'US', [version('2020-01-01', '2021-06-30'), version('2021-01-01', null, 2)])]);
  assert.equal(overlap.status, 1);
  assert.ok(overlap.report.problems.some((p) => p.includes('overlapping active versions')));
});

test('a rule that replaces another must replace a rule above it', { skip: !hasZ3 }, () => {
  const federal = rule('tmp.fed', 'US', [version('2020-01-01', null)]);
  const good = rule('tmp.state', 'AL', [version('2020-01-01', null, 2)], { authority: { type: 'jurisdiction_only', replaces: 'tmp.fed' } });
  assert.equal(checkRules([federal, good]).status, 0);
  const sideways = rule('tmp.other_state', 'AK', [version('2020-01-01', null, 3)], { authority: { type: 'jurisdiction_only', replaces: 'tmp.state' } });
  const bad = checkRules([federal, good, sideways]);
  assert.equal(bad.status, 1);
  assert.ok(bad.report.problems.some((p) => p.includes('is not an ancestor')), bad.report.problems.join('\n'));

  const illinois = rule('tmp.illinois', 'IL', [version('2020-01-01', null)]);
  const cookCounty = rule('tmp.cook-county', 'COOK', [version('2020-01-01', null, 2)], { authority: { type: 'local_option', replaces: 'tmp.illinois' } });
  const local = checkRules([illinois, cookCounty]);
  assert.equal(local.status, 0, local.report.problems.join('\n'));
});

test('a rule that replaces another without naming its authority type fails', { skip: !hasZ3 }, () => {
  const federal = rule('tmp.fed', 'US', [version('2020-01-01', null)]);
  const noType = rule('tmp.state', 'AL', [version('2020-01-01', null, 2)], { authority: { replaces: 'tmp.fed' } });
  const { status, report } = checkRules([federal, noType]);
  assert.equal(status, 1);
  assert.ok(report.problems.some((p) => p.includes('must name its authority type')), report.problems.join('\n'));
});

test('a rule jurisdiction must exist in the release hierarchy', { skip: !hasZ3 }, () => {
  const { status, report } = checkRules([rule('tmp.unknown', 'Unknown', [version('2020-01-01', null)])]);
  assert.equal(status, 1);
  assert.ok(report.problems.some((p) => p.includes("jurisdiction 'Unknown' is missing from the supplied hierarchy")), report.problems.join('\n'));
});
