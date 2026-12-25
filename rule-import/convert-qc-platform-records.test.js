import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const IMPORTER = join(REPO_ROOT, 'rule-import', 'convert-qc-platform-records.py');
const VALIDATOR = join(REPO_ROOT, 'rule-checks', 'validate-rule-files.py');
const REAL_SCHEMA = join(REPO_ROOT, 'rule-format', 'rule-record.schema.json');
const REAL_FACTS = join(REPO_ROOT, 'catalogs', 'facts.json');
const REAL_JURISDICTIONS = join(REPO_ROOT, 'catalogs', 'jurisdictions.json');

function makeWorkspace(t, { factsCatalog } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rule-import-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, 'rule-format'), { recursive: true });
  mkdirSync(join(dir, 'catalogs'), { recursive: true });
  mkdirSync(join(dir, 'source'), { recursive: true });

  copyFileSync(REAL_SCHEMA, join(dir, 'rule-format', 'rule-record.schema.json'));
  copyFileSync(REAL_JURISDICTIONS, join(dir, 'catalogs', 'jurisdictions.json'));
  if (factsCatalog === undefined) {
    copyFileSync(REAL_FACTS, join(dir, 'catalogs', 'facts.json'));
  } else if (factsCatalog !== null) {
    writeFileSync(join(dir, 'catalogs', 'facts.json'), JSON.stringify(factsCatalog, null, 2));
  }

  return dir;
}

function runImporter(workspaceDir, sourceDir = join(workspaceDir, 'source'), { mergeExisting = false } = {}) {
  const args = [
    IMPORTER,
    sourceDir,
    'example/qc-platform',
    '0123456789abcdef0123456789abcdef01234567',
    'rules/snap',
    '--root',
    workspaceDir,
  ];
  if (mergeExisting) args.push('--merge-existing');
  return spawnSync(
    'python3',
    args,
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
}

function runValidator(workspaceDir) {
  return spawnSync('python3', [VALIDATOR, '--root', workspaceDir], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

function sampleRecord(overrides = {}) {
  return {
    id: 'snap.gross_income_test',
    jurisdiction: 'US',
    program: 'SNAP',
    title: 'SNAP monthly gross income test',
    description: 'Monthly gross income must not exceed the gross income limit.',
    kind: 'test',
    unit: 'bool',
    status: 'active',
    effective: { from: '2026-10-01' },
    inputs: ['fact:gross_income', 'fact:household_size', 'rule:snap.gross-income-limit'],
    expr: { op: 'le', args: [{ fact: 'gross_income' }, 200000] },
    source: {
      citation: '7 CFR 273.9(a)(1)',
      url: 'https://www.ecfr.gov/current/title-7/subtitle-B/chapter-II/subchapter-C/part-273/subpart-D/section-273.9',
      verifiedBy: 'Policy Reviewer',
      verifiedAt: '2026-12-06',
    },
    ...overrides,
  };
}

test('resolves fact units from catalogs/facts.json and imported rules pass validate-rule-files.py', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'snap.json'),
    JSON.stringify({ rules: [sampleRecord()] }, null, 2),
  );

  const importResult = runImporter(dir);
  assert.equal(importResult.status, 0, importResult.stderr);

  const outPath = join(dir, 'rules', 'US', 'snap', 'snap-gross-income-test.json');
  assert.equal(existsSync(outPath), true);
  const rule = JSON.parse(readFileSync(outPath, 'utf8'));

  assert.deepEqual(rule.inputs, [
    { fact: 'gross_income', unit: 'cents' },
    { fact: 'household_size', unit: 'count' },
  ]);
  for (const inp of rule.inputs) {
    assert.notEqual(inp.unit, 'see facts.json');
  }

  const validateResult = runValidator(dir);
  assert.equal(validateResult.status, 0, `${validateResult.stdout}\n${validateResult.stderr}`);
  assert.match(validateResult.stdout, /All checks pass\./);
});

test('rewrites catalog aliases in inputs and logic before rule validation', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'alias.json'),
    JSON.stringify(
      {
        rules: [
          sampleRecord({
            id: 'snap.alias_fact_test',
            inputs: ['fact:adjustedGrossIncome'],
            expr: {
              op: 'le',
              args: [{ fact: 'adjustedGrossIncome' }, 200000],
            },
          }),
        ],
      },
      null,
      2,
    ),
  );

  const importResult = runImporter(dir);
  assert.equal(importResult.status, 0, importResult.stderr);

  const outPath = join(dir, 'rules', 'US', 'snap', 'snap-alias-fact-test.json');
  const rule = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.deepEqual(rule.inputs, [{ fact: 'adjusted_gross_income', unit: 'cents' }]);
  assert.deepEqual(rule.versions[0].logic.expr, {
    op: 'le',
    args: [{ fact: 'adjusted_gross_income' }, 200000],
  });

  const validateResult = runValidator(dir);
  assert.equal(validateResult.status, 0, `${validateResult.stdout}\n${validateResult.stderr}`);
  assert.match(validateResult.stdout, /All checks pass\./);
});

test('resolves explicit unit metadata from input objects, record maps, and file maps', (t) => {
  const customCatalog = {
    format: 'catalog/1',
    count: 3,
    facts: [
      { id: 'custom_income', unit: 'cents', programs: ['snap'], ruleCount: 1 },
      { id: 'custom_wait_days', unit: 'days', programs: ['snap'], ruleCount: 1 },
      { id: 'custom_flag', unit: 'bool', programs: ['snap'], ruleCount: 1 },
    ],
  };
  const dir = makeWorkspace(t, { factsCatalog: customCatalog });

  // Remove custom_income and custom_wait_days from facts.json during import to prove explicit metadata works on its own,
  // then validate with customCatalog afterward.
  writeFileSync(
    join(dir, 'catalogs', 'facts.json'),
    JSON.stringify({ format: 'catalog/1', count: 0, facts: [] }, null, 2),
  );

  writeFileSync(
    join(dir, 'source', 'explicit.json'),
    JSON.stringify(
      {
        fact_units: { custom_flag: 'bool' },
        rules: [
          sampleRecord({
            id: 'snap.explicit_units_test',
            inputs: [
              { fact: 'custom_income', unit: 'cents' },
              'fact:custom_wait_days',
              'fact:custom_flag',
            ],
            inputUnits: { 'fact:custom_wait_days': 'days' },
          }),
        ],
      },
      null,
      2,
    ),
  );

  const importResult = runImporter(dir);
  assert.equal(importResult.status, 0, importResult.stderr);

  const outPath = join(dir, 'rules', 'US', 'snap', 'snap-explicit-units-test.json');
  const rule = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.deepEqual(rule.inputs, [
    { fact: 'custom_flag', unit: 'bool' },
    { fact: 'custom_income', unit: 'cents' },
    { fact: 'custom_wait_days', unit: 'days' },
  ]);

  writeFileSync(join(dir, 'catalogs', 'facts.json'), JSON.stringify(customCatalog, null, 2));
  const validateResult = runValidator(dir);
  assert.equal(validateResult.status, 0, `${validateResult.stdout}\n${validateResult.stderr}`);
});

test('rejects changed content for an imported effective date without rewriting the file', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'v1.json'),
    JSON.stringify({ rules: [sampleRecord({ id: 'snap.conflict_existing' })] }, null, 2),
  );
  assert.equal(runImporter(dir).status, 0);

  const outPath = join(dir, 'rules', 'US', 'snap', 'snap-conflict-existing.json');
  const original = readFileSync(outPath, 'utf8');
  const changedSourceDir = join(dir, 'source-changed');
  mkdirSync(changedSourceDir, { recursive: true });
  writeFileSync(
    join(changedSourceDir, 'v1.json'),
    JSON.stringify(
      {
        rules: [
          sampleRecord({
            id: 'snap.conflict_existing',
            expr: { op: 'le', args: [{ fact: 'gross_income' }, 250000] },
          }),
        ],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(changedSourceDir, 'a-new.json'),
    JSON.stringify(
      { rules: [sampleRecord({ id: 'snap.must_not_partially_write' })] },
      null,
      2,
    ),
  );

  const result = runImporter(dir, changedSourceDir, { mergeExisting: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /conflicts with the existing version/i);
  assert.equal(readFileSync(outPath, 'utf8'), original);
  assert.equal(
    existsSync(join(dir, 'rules', 'US', 'snap', 'snap-must-not-partially-write.json')),
    false,
  );
});

test('does not repair aliases in an existing rule as a side effect of importing new history', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'v1.json'),
    JSON.stringify({ rules: [sampleRecord({ id: 'snap.native_correction' })] }, null, 2),
  );
  assert.equal(runImporter(dir).status, 0);

  const outPath = join(dir, 'rules', 'US', 'snap', 'snap-native-correction.json');
  const existingRule = JSON.parse(readFileSync(outPath, 'utf8'));
  existingRule.versions[0].logic.expr.args[0].fact = 'adjustedGrossIncome';
  writeFileSync(outPath, JSON.stringify(existingRule, null, 2) + '\n');
  const original = readFileSync(outPath, 'utf8');

  const newSourceDir = join(dir, 'source-new');
  mkdirSync(newSourceDir, { recursive: true });
  writeFileSync(
    join(newSourceDir, 'v2.json'),
    JSON.stringify(
      {
        rules: [
          sampleRecord({
            id: 'snap.native_correction',
            effective: { from: '2027-10-01' },
          }),
        ],
      },
      null,
      2,
    ),
  );

  const result = runImporter(dir, newSourceDir, { mergeExisting: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /correct the native rule directly/i);
  assert.equal(readFileSync(outPath, 'utf8'), original);
});

test('rejects an unknown jurisdiction instead of writing outside rules/', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'escape.json'),
    JSON.stringify({ rules: [sampleRecord({ jurisdiction: '../../outside' })] }, null, 2),
  );

  const result = runImporter(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown jurisdiction/i);
  assert.equal(existsSync(join(dir, 'rules')), false);
});

test('fails loudly without writing files when a fact unit is missing from catalogs/facts.json', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'missing.json'),
    JSON.stringify(
      {
        rules: [
          sampleRecord({
            id: 'snap.unknown_fact_test',
            inputs: ['fact:gross_income', 'fact:totally_unknown_fact_xyz'],
          }),
        ],
      },
      null,
      2,
    ),
  );

  const importResult = runImporter(dir);
  assert.notEqual(importResult.status, 0);
  assert.match(importResult.stderr, /totally_unknown_fact_xyz/);
  assert.match(importResult.stderr, /missing unit/i);
  assert.equal(existsSync(join(dir, 'rules')), false);
});

test('fails loudly when explicit unit metadata uses placeholder or invalid schema unit', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'placeholder.json'),
    JSON.stringify(
      {
        rules: [
          sampleRecord({
            id: 'snap.placeholder_unit_test',
            inputs: [{ fact: 'custom_fact', unit: 'see facts.json' }],
          }),
        ],
      },
      null,
      2,
    ),
  );

  const importResult = runImporter(dir);
  assert.notEqual(importResult.status, 0);
  assert.match(importResult.stderr, /invalid unit 'see facts\.json'/i);
  assert.equal(existsSync(join(dir, 'rules')), false);
});

test('fails loudly when explicit unit metadata conflicts with catalogs/facts.json', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'conflict.json'),
    JSON.stringify(
      {
        rules: [
          sampleRecord({
            id: 'snap.conflict_unit_test',
            inputs: [{ fact: 'gross_income', unit: 'count' }],
          }),
        ],
      },
      null,
      2,
    ),
  );

  const importResult = runImporter(dir);
  assert.notEqual(importResult.status, 0);
  assert.match(importResult.stderr, /conflicts with catalogs\/facts\.json/i);
  assert.equal(existsSync(join(dir, 'rules')), false);
});

test('refuses an existing target by default and leaves the imported rule unchanged', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'v1.json'),
    JSON.stringify({ rules: [sampleRecord({ id: 'snap.refuse_existing' })] }, null, 2),
  );
  assert.equal(runImporter(dir).status, 0);

  const outPath = join(dir, 'rules', 'US', 'snap', 'snap-refuse-existing.json');
  const original = readFileSync(outPath, 'utf8');
  const repeated = runImporter(dir);
  assert.notEqual(repeated.status, 0);
  assert.match(repeated.stderr, /use --merge-existing/i);
  assert.equal(readFileSync(outPath, 'utf8'), original);
});

test('merges only new versions and is byte-idempotent when the same source is repeated', (t) => {
  const dir = makeWorkspace(t);
  writeFileSync(
    join(dir, 'source', 'v1.json'),
    JSON.stringify(
      {
        rules: [
          sampleRecord({
            id: 'snap.merge_test',
            effective: { from: '2025-10-01', to: '2026-09-30' },
            inputs: ['fact:gross_income'],
          }),
        ],
      },
      null,
      2,
    ),
  );

  const firstImport = runImporter(dir);
  assert.equal(firstImport.status, 0, firstImport.stderr);

  const v2Dir = join(dir, 'source-v2');
  mkdirSync(v2Dir, { recursive: true });
  writeFileSync(
    join(v2Dir, 'v2.json'),
    JSON.stringify(
      {
        rules: [
          sampleRecord({
            id: 'snap.merge_test',
            effective: { from: '2026-10-01' },
            inputs: ['fact:household_size'],
          }),
        ],
      },
      null,
      2,
    ),
  );

  const secondImport = runImporter(dir, v2Dir, { mergeExisting: true });
  assert.equal(secondImport.status, 0, secondImport.stderr);

  const outPath = join(dir, 'rules', 'US', 'snap', 'snap-merge-test.json');
  const rule = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.equal(rule.versions.length, 2);
  assert.deepEqual(rule.inputs, [
    { fact: 'gross_income', unit: 'cents' },
    { fact: 'household_size', unit: 'count' },
  ]);
  const afterMerge = readFileSync(outPath, 'utf8');

  const repeatedImport = runImporter(dir, v2Dir, { mergeExisting: true });
  assert.equal(repeatedImport.status, 0, repeatedImport.stderr);
  assert.match(repeatedImport.stdout, /unchanged.*1/);
  assert.equal(readFileSync(outPath, 'utf8'), afterMerge);

  const validateResult = runValidator(dir);
  assert.equal(validateResult.status, 0, `${validateResult.stdout}\n${validateResult.stderr}`);
});

function importOne(t, records, options) {
  const dir = makeWorkspace(t);
  writeFileSync(join(dir, 'source', 'one.json'), JSON.stringify({ rules: records }, null, 2));
  return { dir, result: runImporter(dir, undefined, options) };
}

test('keeps the status, value, period, limit and bound of a parameter', (t) => {
  const { dir, result } = importOne(t, [
    sampleRecord({
      id: 'snap.gross_income_limit', kind: 'parameter', unit: 'cents', title: 'SNAP monthly gross income limit', status: 'draft',
      value: 250000, expr: undefined, inputs: [], limit: 'max', floorId: 'snap.federal_limit',
    }),
    sampleRecord({ id: 'snap.federal_limit', kind: 'parameter', unit: 'cents', title: 'SNAP annual limit', value: 0, expr: undefined, inputs: [] }),
    sampleRecord({ id: 'snap.interview_days', kind: 'parameter', unit: 'days', title: 'SNAP interview days', value: 30, expr: undefined, inputs: [] }),
  ]);
  assert.equal(result.status, 0, result.stderr);
  const read = (name) => JSON.parse(readFileSync(join(dir, 'rules', 'US', 'snap', `${name}.json`), 'utf8'));
  const limit = read('snap-gross-income-limit');
  assert.equal(limit.versions[0].status, 'draft', 'a draft stays a draft');
  assert.equal(limit.versions[0].value, 250000);
  assert.equal('logic' in limit.versions[0], false);
  assert.equal(limit.period, 'month');
  assert.equal(limit.limit, 'max');
  assert.equal(limit.bounded_by, 'snap.federal-limit');
  assert.equal(read('snap-federal-limit').versions[0].value, 0, 'zero is a value');
  assert.equal(read('snap-federal-limit').period, 'year');
  assert.equal(read('snap-interview-days').period, 'none');
});

test('refuses an import whose active versions overlap an existing one, and leaves the file unchanged', (t) => {
  const record = (effective, value) => sampleRecord({
    id: 'snap.overlap_test', kind: 'parameter', unit: 'cents', title: 'SNAP monthly limit', value, expr: undefined, inputs: [], effective,
  });
  const { dir, result } = importOne(t, [record({ from: '2025-10-01', to: '2026-10-01' }, 100)]);
  assert.equal(result.status, 0, result.stderr);
  const outPath = join(dir, 'rules', 'US', 'snap', 'snap-overlap-test.json');
  const before = readFileSync(outPath, 'utf8');
  const next = join(dir, 'source-next');
  mkdirSync(next);
  writeFileSync(join(next, 'next.json'), JSON.stringify({ rules: [record({ from: '2026-10-01' }, 200)] }));
  const overlap = runImporter(dir, next, { mergeExisting: true });
  assert.notEqual(overlap.status, 0);
  assert.match(overlap.stderr, /active versions starting 2025-10-01 and 2026-10-01 overlap/);
  assert.equal(readFileSync(outPath, 'utf8'), before);
});
