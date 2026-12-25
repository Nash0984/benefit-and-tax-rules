// What the GitHub workflows and the Cloudflare scripts must do. The files are read without their comments and as jobs
// and steps, so a check that was commented out, made optional or moved after the publish does not pass here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './run-all-checks.js';
import { WORKFLOWS, commandsIn, parseWorkflow, readScript, readWorkflow } from './workflow-test-helper.js';

const checks = readWorkflow('checks.yml');
const publishing = readWorkflow('publish-rules-to-neon.yml');
const migration = readWorkflow('migrate-rules-database.yml');
const release = readWorkflow('release-the-approved-rules.yml');
const source = (name) => readFileSync(join(REPO_ROOT, '.github/workflows', name), 'utf8');
const stepNamed = (job, name) => {
  const found = job.steps.filter((step) => step.name === name);
  assert.equal(found.length, 1, `one step named "${name}"`);
  return found[0];
};
/** The one step of a job that runs exactly `command`, whatever its result does to the job. */
const stepRunning = (job, command) => {
  const found = job.steps.filter((step) => commandsIn(step.run ?? '').includes(command));
  assert.equal(found.length, 1, `one step runs "${command}"`);
  return found[0];
};
/** A check that counts: it always runs, and its failure fails the job. */
const mustPass = (job, command) => {
  const step = stepRunning(job, command);
  assert.equal(step.if, undefined, `"${command}" runs every time`);
  assert.equal(step['continue-on-error'], undefined, `a failing "${command}" stops the job`);
  assert.equal(commandsIn(step.run).length, 1, `nothing hides the result of "${command}"`);
  return step;
};

test('the workflow reader sees what a workflow does, not what its comments say', () => {
  const read = parseWorkflow([
    'on:', '  push:', '    branches: [main, next] # only these', 'jobs:', '  a:', '    steps:',
    '      # - run: npm test', '      - name: One # note', '        run: |', '          # npm run check', '          echo "a # b"', '      - uses: x@y', '        with: {}', "        if: a == 'b'", 'empty:', '',
  ].join('\n'));
  assert.deepEqual(read, {
    on: { push: { branches: ['main', 'next'] } },
    jobs: { a: { steps: [{ name: 'One', run: '# npm run check\necho "a # b"\n' }, { uses: 'x@y', with: {}, if: "a == 'b'" }] } },
    empty: null,
  });
  assert.deepEqual(commandsIn('# npm run check\nnpm \\\n  test # all\n'), ['npm test']);
  assert.throws(() => parseWorkflow('a: &anchor 1\n'), /does not know this YAML/u);
  assert.throws(() => parseWorkflow('a: 1\na: 2\n'), /repeats a/u);
});

test('these checks cover every workflow there is', () => {
  assert.deepEqual(readdirSync(join(REPO_ROOT, '.github/workflows')).sort(), WORKFLOWS);
});

test('rule checks run on every pull request and on main', () => {
  assert.equal(Object.hasOwn(checks.on, 'pull_request'), true);
  assert.equal(checks.on.pull_request, null, 'no branch or path is left out');
  assert.deepEqual(checks.on.push, { branches: ['main'] });
});

test('the pull request workflow runs the rule checks, the unit tests, the database tests and the browser tests', () => {
  const { 'rules-and-tests': rules, 'browser-tests': browser } = checks.jobs;
  mustPass(rules, 'npm run check-rules');
  mustPass(rules, 'npm run test:db');
  mustPass(rules, 'npm audit --audit-level=high');
  assert.equal(mustPass(rules, 'npm run test:unit').env.REQUIRE_PROOF_CHECK, '1', 'the proof tests fail, not skip, without cvc5 or Ethos');
  mustPass(browser, 'npm run test:browser');
  assert.match(browser.env.CHROMIUM_PATH, /^\/usr\/bin\//u, 'the browser of the runner');
  for (const job of [rules, browser]) {
    assert.equal(job.if, undefined);
    assert.equal(job['continue-on-error'], undefined);
    assert.equal(job['runs-on'], 'ubuntu-latest');
  }
});

test('"Rule checks and unit tests" passes only when every other job ran and passed', () => {
  const { checks: result, ...others } = checks.jobs;
  assert.equal(result.name, 'Rule checks and unit tests');
  assert.equal(result.if, 'always()', 'a skipped required check counts as passed on GitHub');
  assert.equal(result['continue-on-error'], undefined);
  assert.deepEqual(result.needs, Object.keys(others));
  const [step, ...more] = result.steps;
  assert.equal(more.length, 0);
  assert.equal(step['continue-on-error'], undefined);
  assert.equal(step.if, undefined);
  const commands = commandsIn(step.run);
  for (const job of Object.keys(others)) {
    const [name] = Object.entries(step.env).find(([, value]) => value === `\${{ needs.${job}.result }}`) ?? [];
    assert.ok(name, `it reads the result of ${job}`);
    assert.ok(commands.includes(`test "$${name}" = success`), `it requires ${job} to have succeeded`);
  }
});

test('every test file is run by one of the commands the pull request workflow runs', () => {
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const patterns = ['test:unit', 'test:db', 'test:browser'].flatMap((name) => {
    assert.match(scripts[name], /^node --test (?:"[^"]+" ?)+$/u, `${name} only runs tests`);
    return [...scripts[name].matchAll(/"([^"]+)"/gu)].map(([, glob]) => new RegExp(`^${glob.replaceAll('.', '\\.').replaceAll('*', '[^/]*')}$`, 'u'));
  });
  const files = readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'rules'].includes(entry.name))
    .flatMap(({ name }) => readdirSync(join(REPO_ROOT, name), { recursive: true }).map((path) => `${name}/${path}`))
    .filter((path) => path.endsWith('.test.js') && !path.includes('node_modules/'));
  assert.ok(files.length >= 33, `${files.length} test files found`);
  assert.deepEqual(files.filter((path) => !patterns.some((pattern) => pattern.test(path))), [], 'these never run');
});

test('the pull request workflow reads no secrets and has read-only access', () => {
  assert.doesNotMatch(source('checks.yml'), /secrets\s*[.[]|github\.token/u);
  assert.deepEqual(checks.permissions, {});
  for (const [name, job] of Object.entries(checks.jobs)) assert.deepEqual(job.permissions ?? {}, name === 'checks' ? {} : { contents: 'read' });
});

test('every action in every workflow is pinned to a commit, the same one everywhere', () => {
  const pins = new Map();
  for (const name of WORKFLOWS) {
    for (const job of Object.values(readWorkflow(name).jobs)) {
      for (const { uses } of job.steps.filter((step) => step.uses)) {
        const [, action, commit] = /^([\w.-]+\/[\w./-]+)@([0-9a-f]{40})$/u.exec(uses) ?? assert.fail(`${name}: ${uses} is not pinned to a commit`);
        assert.equal(pins.get(action) ?? commit, commit, `${name}: ${action}`);
        pins.set(action, commit);
      }
    }
  }
  assert.ok(pins.has('actions/checkout'));
});

test('a publish starts from main only, one at a time, and with one job', () => {
  assert.deepEqual(publishing.on, { push: { branches: ['main'] }, workflow_dispatch: null });
  assert.deepEqual(publishing.permissions, {});
  assert.deepEqual(publishing.concurrency, { group: 'publish-rules-to-neon', 'cancel-in-progress': false });
  assert.deepEqual(Object.keys(publishing.jobs), ['publish']);
  const { publish } = publishing.jobs;
  assert.equal(publish.if, "github.ref == 'refs/heads/main'");
  assert.deepEqual(publish.permissions, { contents: 'read' });
  assert.equal(publish['continue-on-error'], undefined);
  assert.equal(publishing.name, 'Publish rules to Neon', 'the name the release button tells people to look for');
});

const PUBLISH = 'node rule-publishing/publish-release-to-neon.js --commit "$GITHUB_SHA" --channel staging --manifest-out release-manifest.txt';

test('a publish goes to staging, only after every check passed, and only for the commit that was checked', () => {
  const { publish } = publishing.jobs;
  const at = publish.steps.indexOf(stepRunning(publish, PUBLISH));
  for (const command of ['npm run check-rules', 'npm run test:unit', 'npm run test:db']) {
    assert.ok(publish.steps.indexOf(mustPass(publish, command)) < at, `"${command}" comes before the publish`);
  }
  assert.equal(stepRunning(publish, 'npm run test:unit').env.REQUIRE_PROOF_CHECK, '1');
  const step = publish.steps[at];
  assert.equal(step.if, undefined, 'a failed check stops it');
  const commands = commandsIn(step.run);
  assert.ok(commands.indexOf('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"') >= 0);
  assert.ok(commands.indexOf('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"') < commands.indexOf(PUBLISH));
  const published = publish.steps.flatMap(({ run }) => commandsIn(run ?? '')).filter((command) => /publish-release|promote-release|release-approved-rules/u.test(command));
  assert.deepEqual(published, [PUBLISH], 'no step moves production');
  assert.equal(publish.steps[0].with['fetch-depth'], 0, 'the full history says which of two versions is newer');
});

test('the publishing secret is given to the step that publishes and to no other', () => {
  const { publish } = publishing.jobs;
  assert.equal(publish.env, undefined);
  assert.equal(publishing.env, undefined);
  const withSecret = publish.steps.filter((step) => JSON.stringify(step).includes('secrets.'));
  assert.deepEqual(withSecret, [stepRunning(publish, PUBLISH)]);
});

test('the release button starts by hand only, asks for nothing and runs on main only', () => {
  assert.equal(release.name, 'Release the approved rules');
  assert.deepEqual(release.on, { workflow_dispatch: null }, 'no other trigger and no inputs');
  assert.deepEqual(Object.keys(release.jobs), ['release']);
  assert.equal(release.jobs.release.if, "github.ref == 'refs/heads/main'");
});

test('the release button can only read the repository, and runs one release at a time', () => {
  assert.deepEqual(release.permissions, {});
  assert.deepEqual(release.jobs.release.permissions, { actions: 'read', contents: 'read' });
  assert.equal(release.concurrency['cancel-in-progress'], false);
  assert.ok(release.jobs.release['timeout-minutes'] >= 40, 'longer than the 30 minutes it may wait');
});

test('the release button puts no expression inside a command, and runs the release script', () => {
  const commands = release.jobs.release.steps.filter((step) => step.run);
  assert.equal(commands.length, 3);
  for (const { run } of commands) {
    assert.doesNotMatch(run, /\$\{\{/u);
    assert.equal(commandsIn(run).length, 1);
  }
  assert.equal(stepNamed(release.jobs.release, 'Check, release and confirm').run, 'node rule-publishing/release-approved-rules.js');
});

test('a release run that fails before its script starts still says that nothing was released', () => {
  const { steps } = release.jobs.release;
  assert.equal(stepNamed(release.jobs.release, 'Check, release and confirm').id, 'release');
  assert.equal(steps.at(-1).if, "failure() && steps.release.outcome == 'skipped'");
  assert.match(steps.at(-1).run, /^printf '# Nothing was released/u);
});

test('the database tests use a PostgreSQL service inside the job, before anything is published', () => {
  for (const [name, job] of [['checks.yml', checks.jobs['rules-and-tests']], ['publish-rules-to-neon.yml', publishing.jobs.publish]]) {
    assert.equal(job.services.postgres.image, 'postgres:17', 'the same major version as Neon');
    const address = mustPass(job, 'npm run test:db').env?.TEST_DATABASE_URL ?? job.env?.TEST_DATABASE_URL;
    assert.equal(address, 'postgresql://postgres@127.0.0.1:5432/postgres', name);
    assert.doesNotMatch(source(name), /PUBLISHING_TEST_DATABASE_URL/u);
  }
});

test('the database changes only by hand, from main, and only when "apply" was chosen', () => {
  assert.deepEqual(Object.keys(migration.on), ['workflow_dispatch']);
  assert.equal(migration.on.workflow_dispatch.inputs.mode.default, 'plan');
  const { migrate } = migration.jobs;
  assert.equal(migrate.if, "github.ref == 'refs/heads/main'");
  assert.equal(migrate.environment, 'rules-db-migrations');
  const migrations = migrate.steps.flatMap((step) => commandsIn(step.run ?? '').filter((command) => command.includes('db:migrate')).map((command) => [step.if, command]));
  assert.deepEqual(migrations, [
    ["inputs.mode == 'plan'", 'npm run db:migrate -- up --dry-run --migrations-dir rule-publishing/migrations'],
    ["inputs.mode == 'apply'", 'npm run db:migrate -- up --migrations-dir rule-publishing/migrations'],
  ]);
  const history = stepRunning(migrate, 'node rule-publishing/assert-migration-history.js');
  assert.equal(history['continue-on-error'], undefined);
});

/** The index of the one line of a script that is, or contains, `text`. */
const lineOf = (lines, text) => {
  const found = lines.flatMap((line, index) => (line === text || (text.endsWith('…') && line.includes(text.slice(0, -1))) ? [index] : []));
  assert.equal(found.length, 1, `one line reads "${text}"`);
  return found[0];
};

test('every Cloudflare script stops at the first command that fails', () => {
  for (const name of ['cloudflare-build.sh', 'cloudflare-deploy.sh', 'cloudflare-preview.sh']) {
    assert.equal(readScript(name)[0], 'set -Eeuo pipefail', name);
    assert.equal(readScript(name).filter((line) => /\bset \+|\|\| (?:true|:)/u.test(line)).length, 0, name);
  }
});

test('the Cloudflare build runs the rule checks and the unit tests, then bundles without deploying', () => {
  const build = readScript('cloudflare-build.sh');
  const order = ['npm run check-rules', 'npm run test:unit', 'npx --no-install wrangler deploy…'].map((text) => lineOf(build, text));
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
  assert.match(build[order[2]], /^npx --no-install wrangler deploy --dry-run --outdir \S+ --config http-api-worker\/wrangler\.jsonc$/u);
  assert.equal(build.some((line) => /publish-release|promote-release|npm test\b|test:db|DATABASE_URL/u.test(line)), false, 'the database tests run on GitHub, never against Neon');
});

test('the Cloudflare deploy publishes the checked commit of main to staging, before it deploys', () => {
  const deploy = readScript('cloudflare-deploy.sh');
  for (const [guard, words] of [
    ['if [[ "$WORKERS_CI" != "1" ]]; then', /outside Cloudflare/u],
    ['if [[ "$WORKERS_CI_BRANCH" != "main" ]]; then', /non-production branch/u],
    ['if [[ "$checked_out_commit" != "$WORKERS_CI_COMMIT_SHA" ]]; then', /does not match/u],
  ]) {
    const at = lineOf(deploy, guard);
    assert.match(deploy[at + 1], words);
    assert.equal(deploy[at + 2], 'exit 1');
    assert.ok(at < lineOf(deploy, 'node rule-publishing/publish-release-to-neon.js…'));
  }
  const publish = lineOf(deploy, 'node rule-publishing/publish-release-to-neon.js…');
  assert.equal(deploy[publish], 'node rule-publishing/publish-release-to-neon.js --commit "$WORKERS_CI_COMMIT_SHA" --channel staging --manifest-out "$manifest_file" --channel-commit-out "$channel_commit_file"');
  const bundle = lineOf(deploy, 'npx --no-install wrangler deploy --config http-api-worker/wrangler.jsonc');
  assert.ok(publish < bundle);
  const compared = lineOf(deploy, 'if ! cmp --silent "$manifest_file" "$remote_manifest_file"; then');
  assert.ok(bundle < compared);
  assert.equal(deploy[compared + 2], 'exit 1');
  assert.ok(lineOf(deploy, 'if [[ "$verified_index" != "true" ]]; then') < compared);
  assert.equal(deploy.some((line) => /promote-release|--channel production/u.test(line)), false, 'a deploy never moves production');
});

test('the Cloudflare preview deploys nothing', () => {
  assert.equal(readScript('cloudflare-preview.sh').some((line) => /wrangler|publish-release|npx/u.test(line) && !line.startsWith('echo ')), false);
});
