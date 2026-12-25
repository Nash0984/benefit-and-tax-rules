import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRuleService, readRuleFiles } from './rule-library.js';
import { RuleBook } from '../rule-engine/rule-book.js';

const book = new RuleBook(readRuleFiles().map(({ rule }) => rule));
const service = loadRuleService();
const HOUSEHOLD = Object.freeze({
  hh: 3, earned: 200000, unearned: 0, rent: 180000, util: 0, medical: 0, depcare: 0, child: 0,
  ed: false, cat: false, homeless: false, homeless_actual: false, initial: false,
});
const allotment = (facts, day = '2026-12-01') => book.value('snap.allotment', { ...HOUSEHOLD, ...facts }, day);

test('SNAP in Hawaii, fiscal year 2027: no shelter cap is available, and the 48-State cap is never used', () => {
  const hawaii = { jurisdiction_code: 'HI' };
  assert.throws(() => book.value('snap.l27', hawaii, '2026-10-01'), { code: 'geo_lookup_miss', message: /^Figure not available: .*hawaii/u });
  assert.throws(() => allotment(hawaii), /^RuleError: Figure not available/u);
  assert.throws(
    () => service.evaluateRule({ id: 'snap.allotment', on: '2026-12-01', facts: { ...HOUSEHOLD, ...hawaii } }),
    { status: 422, code: 'rule_refused', message: /^Figure not available/u },
  );
  assert.equal(book.value('snap.shelter-cap.published', hawaii, '2026-10-01'), false);
  // The day before, last year's cap answers.
  assert.equal(book.value('snap.l27', hawaii, '2026-09-30'), 100300);
  // No cap is needed with an elderly or disabled member, or with no excess shelter cost.
  assert.equal(allotment({ ...hawaii, ed: true }), 126400);
  assert.equal(allotment({ ...hawaii, rent: 10000 }), 91800);
});

test('SNAP asks where the household lives, and refuses a place with no SNAP amounts', () => {
  assert.deepEqual(book.missingFacts('snap.allotment', { ...HOUSEHOLD, jurisdiction_code: 'PA' }, '2026-12-01'), []);
  assert.deepEqual(book.missingFacts('snap.allotment', { ...HOUSEHOLD, jurisdiction_code: 'AK' }, '2026-12-01'), ['alaska_allotment_area']);
  assert.ok(book.missingFacts('snap.allotment', HOUSEHOLD, '2026-12-01').includes('jurisdiction_code'));
  assert.throws(() => allotment({ jurisdiction_code: 'PR' }), { code: 'geo_lookup_miss' });
  assert.throws(() => allotment({ jurisdiction_code: 'AK', alaska_allotment_area: 'rural' }), { code: 'geo_lookup_miss' });
});

test('SNAP in the 48 States and DC is unchanged', () => {
  for (const jurisdiction_code of ['US', 'PA', 'PHL', 'CA', 'DC']) {
    assert.equal(allotment({ jurisdiction_code }), 62300, jurisdiction_code);
  }
});
