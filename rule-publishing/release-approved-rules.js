// Puts the approved rules live: the work behind the "Release the approved rules" button on GitHub
// (.github/workflows/release-the-approved-rules.yml). It takes no commit or hash from the person pressing the button.
//
//   1. Waits for publishing to finish by itself, up to 30 minutes, so nobody has to time the press. It still releases only
//      the version main held when the button was pressed.
//   2. Checks that staging holds the latest approved version: the newest "Publish rules to Neon" run on main has
//      finished successfully, no other run of it is under way, and staging and this run are at that same commit.
//   3. Calls promoteRelease, the function behind `npm run promote-release`, so every check of that command stays in force.
//   4. Reads production back from the database and from the public API.
//   5. Writes a plain-words summary to the run page, also when it stops.
//
// Secrets and tokens are read from the environment only and are never printed.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { publishedRulesInPostgres } from '../http-api-worker/published-rules-in-postgres.js';
import { ROOT } from '../rule-lookup/rule-library.js';
import { promoteRelease } from './publish-release-to-neon.js';

const PUBLISH_WORKFLOW = 'publish-rules-to-neon.yml';
const COMMIT = /^[0-9a-f]{40}$/u;
const LISTED_CHANGES = 50;
const PUBLISH_AGAIN = 'Open Actions, "Publish rules to Neon", and press Run workflow. When it shows a green check, press Run workflow on "Release the approved rules" again.';

/** A stop with words for the person who pressed the button. `released` is 'no', 'yes' or 'unknown'. */
export class ReleaseStopped extends Error {
  constructor(message, nextStep, { released = 'no', cause } = {}) {
    super(message, { cause });
    this.name = 'ReleaseStopped';
    this.nextStep = nextStep;
    this.released = released;
  }
}

/** Throws unless `staged` is the version from the newest, successful publish of main, which is also where this run started. */
export function assertReadyToRelease({ publishRuns, staged, startedFrom }) {
  const [latest] = publishRuns;
  if (!latest) throw new ReleaseStopped('No publish of the approved rules was found.', PUBLISH_AGAIN);
  if (publishRuns.some((run) => run.status !== 'completed')) {
    throw new ReleaseStopped(
      'A version of the rules is still being published, and it took longer than this run could wait.',
      'Wait until the newest "Publish rules to Neon" run shows a green check. Then press Run workflow again.',
    );
  }
  if (latest.conclusion !== 'success') {
    throw new ReleaseStopped('The latest publish of the approved rules did not finish successfully, so there is nothing safe to release.', PUBLISH_AGAIN);
  }
  if (startedFrom !== latest.head_sha) {
    throw new ReleaseStopped(
      'The approved rules changed after this run was started, or their publish has not started yet.',
      `Wait a few minutes, then start a new run with Run workflow instead of re-running this one. If it stops here again: ${PUBLISH_AGAIN}`,
    );
  }
  if (staged?.commit !== latest.head_sha) {
    throw new ReleaseStopped('The version waiting for release is not the latest approved one.', PUBLISH_AGAIN);
  }
}

/** True while there is something to wait for: a publish under way, or the publish of `startedFrom` not listed yet. */
export function publishingUnderWay(publishRuns, startedFrom) {
  const own = publishRuns.findIndex((run) => run.head_sha === startedFrom);
  if (own === -1) return 'not started';
  // A newer version was approved after the press. Waiting cannot make this run release it, so the checks stop it at once.
  if (publishRuns.slice(0, own).some((run) => run.head_sha !== startedFrom)) return false;
  return publishRuns.some((run) => run.status !== 'completed') ? 'running' : false;
}

/**
 * Waits until no publish is under way, up to `attempts` looks. A publish that never appears is given `attemptsToStart`
 * looks. It decides nothing: `assertReadyToRelease` checks the result, also after the wait has run out.
 */
export async function waitForPublishing(readPublishRuns, startedFrom, {
  attempts = 61, attemptsToStart = 7, say = () => {}, wait = () => new Promise((resolve) => { setTimeout(resolve, 30_000); }),
} = {}) {
  let told = '';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // One failed read must not end a long wait. The check after the wait reads the list again and reports a lasting failure.
    const state = await readPublishRuns().then((runs) => publishingUnderWay(runs, startedFrom), () => 'unreadable');
    if (!state || (state === 'not started' && attempt >= attemptsToStart)) return;
    if (!told) { told = 'yes'; say('Publishing is still under way. This run waits for it, then releases. There is nothing to do.'); }
    if (attempt < attempts) await wait();
  }
}

/** Reads `git log` records of hash, subject and body (fields split by \x1f, records ended by \x1e) as approved changes. */
export function approvedChanges(log) {
  return log.split('\x1e').map((record) => record.trim()).filter(Boolean).map((record) => {
    const [commit, subject, body = ''] = record.split('\x1f');
    const merged = /^Merge pull request #(\d+) /u.exec(subject);
    if (merged) return { number: Number(merged[1]), title: body.trim().split('\n')[0] || subject };
    const squashed = /^(.*) \(#(\d+)\)$/u.exec(subject);
    if (squashed) return { number: Number(squashed[2]), title: squashed[1] };
    return { number: null, title: subject, commit };
  });
}

/** The changes on main after `from`, up to `to`, newest first; null when this checkout does not hold both commits. */
export function changesSince(from, to, root = ROOT) {
  if (!COMMIT.test(from) || !COMMIT.test(to)) return null;
  try {
    return approvedChanges(execFileSync(
      'git', ['log', '--first-parent', '--format=%H%x1f%s%x1f%b%x1e', `${from}..${to}`],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
    ));
  } catch {
    return null;
  }
}

const sameRelease = (a, b) => a?.commit === b.commit && a.manifestSha256 === b.manifestSha256;

/** Waits until the public API answers with the released version. */
export async function confirmLive(readLive, released, { attempts = 12, wait = () => new Promise((resolve) => { setTimeout(resolve, 10_000); }) } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const live = await readLive().catch(() => null);
    if (sameRelease(live, released)) return;
    if (attempt < attempts) await wait();
  }
  throw new ReleaseStopped(
    'The database now points to the new version, but the public address could not be confirmed to serve it.',
    'Wait a few minutes and press Run workflow again. It is safe: it only checks when the rules are already live.',
    { released: 'yes' },
  );
}

/** Releases what is staged. `client` is a connected pg client; the other readers reach GitHub, git and the public API. */
export async function releaseApprovedRules({ client, startedFrom, readPublishRuns, readLive, readChanges, readCounts, liveCheck }) {
  const store = publishedRulesInPostgres(async (text, params) => (await client.query(text, params)).rows);
  // What an unexpected error has to say about the release, kept current as the steps go by.
  let releasedSoFar = 'no';
  try {
    const publishRuns = await readPublishRuns();
    const staged = await store.channelRelease('staging');
    assertReadyToRelease({ publishRuns, staged, startedFrom });

    const before = await store.channelRelease('production');
    const alreadyLive = sameRelease(before, staged);
    let released = before;
    if (!alreadyLive) {
      releasedSoFar = 'unknown';
      const refusal = await promoteRelease(client, staged).then(() => null, (error) => error);
      released = await store.channelRelease('production');
      if (!sameRelease(released, staged)) {
        throw new ReleaseStopped(
          `The release command refused: ${withoutDatabaseUrl(refusal?.message ?? 'production still points to the earlier version.')}`,
          'Wait a few minutes and press Run workflow again. If it stops here a second time, ask for this run to be looked at.',
          { cause: refusal },
        );
      }
    }
    releasedSoFar = 'yes';
    await confirmLive(readLive, released, liveCheck);
    const previous = alreadyLive ? null : before;
    return {
      alreadyLive,
      released,
      previous,
      changes: previous ? readChanges(previous.commit, released.commit) : null,
      counts: previous ? await readCounts(previous.commit, released.commit).catch(() => null) : null,
    };
  } catch (error) {
    throw asStop(error, releasedSoFar);
  }
}

const withoutDatabaseUrl = (text) => String(text).replace(/postgres(?:ql)?:\/\/[^\s"'`]+/giu, '[database address removed]');
const short = (commit) => commit.slice(0, 8);
const count = (value) => value.toLocaleString('en-US');
const plain = (text) => text.replace(/\s+/gu, ' ').trim().replace(/[\\`*_[\]<>|#@~]/gu, '\\$&');
const day = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', dateStyle: 'long' });
const time = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeStyle: 'short' });
const when = (value) => `${day.format(new Date(value))} at ${time.format(new Date(value)).replace(/\s/gu, ' ')} ET`;

function changeList(changes, repositoryUrl) {
  if (!changes) return ['The approved changes could not be listed.'];
  const lines = changes.slice(0, LISTED_CHANGES).map(({ number, title, commit }) => (number
    ? `- [#${number}](${repositoryUrl}/pull/${number}) ${plain(title)}`
    : `- ${plain(title)} (${short(commit)})`));
  if (changes.length > LISTED_CHANGES) lines.push(`- and ${changes.length - LISTED_CHANGES} more`);
  return lines;
}

/** The Markdown shown on the run page after a release, or when the release was already live. */
export function renderSummary({ alreadyLive, released, previous, changes, counts }, { repositoryUrl }) {
  const lines = alreadyLive
    ? ['# The approved rules were already live', '', 'Nothing needed to change. The public address serves the latest approved version.', '']
    : ['# The approved rules are live', '', 'The public address now serves this version. Answers it gave a moment ago can be reused for up to 5 minutes.', ''];
  lines.push(
    `- **Version:** ${short(released.commit)}, published for release on ${when(released.publishedAt)}`,
    `- **Went live:** ${when(released.updatedAt)}`,
    `- **Rules in it:** ${count(released.rules)}`,
  );
  if (!alreadyLive) {
    lines.push(counts
      ? `- **Rules different from the last release:** ${count(counts.changed)} changed, ${count(counts.added)} added, ${count(counts.removed)} removed`
      : '- **Rules different from the last release:** these could not be counted');
    lines.push('', '## What this release added', '', ...changeList(changes, repositoryUrl));
    lines.push('', 'Websites and tools that keep their own copy of the rules change only when each one is updated.');
  }
  lines.push(
    '', '## How to go back', '',
    ...(previous ? [`The version before this one was ${short(previous.commit)}, published for release on ${when(previous.publishedAt)}.`, ''] : []),
    'This button only releases the newest approved version. To go back, undo each change you no longer want: open its request on GitHub, press **Revert**, approve the new request, wait for "Publish rules to Neon" to show a green check, then press this button again.',
    ...(changes?.some(({ number }) => !number) ? ['', 'A change with no # number was made without a request, so it has no **Revert** button. Ask for its undo to be prepared as a new request.'] : []),
    '',
  );
  return lines.join('\n');
}

const HEADINGS = {
  no: 'Nothing was released',
  yes: 'The rules were released, but the check afterward failed',
  unknown: 'It is not clear whether the rules were released',
};

/** Unexpected errors keep only a cleaned message; `ReleaseStopped` already carries words for the reader. */
export function asStop(error, released = 'unknown') {
  if (error instanceof ReleaseStopped) return error;
  return new ReleaseStopped(
    `Something unexpected went wrong: ${withoutDatabaseUrl(error?.message ?? error)}`,
    'Press Run workflow again. It is safe: if the rules are already live, it only says so.',
    { released, cause: error },
  );
}

/** The Markdown shown on the run page when the run stops. */
export function renderStopped(error) {
  const stop = asStop(error);
  return `# ${HEADINGS[stop.released]}\n\n${stop.message}\n\n**What to do:** ${stop.nextStep}\n`;
}

/** One GitHub Actions workflow command, escaped so that its text cannot start another one. */
export function workflowCommand(kind, title, message) {
  const data = (text) => text.replace(/%/gu, '%25').replace(/\r/gu, '%0D').replace(/\n/gu, '%0A');
  return `::${kind} title=${data(title).replace(/:/gu, '%3A').replace(/,/gu, '%2C')}::${data(message)}`;
}

async function readJson(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}.`);
  return response.json();
}

function requiredEnvironment(environment, ...names) {
  const missing = names.filter((name) => !environment[name]);
  if (missing.length) {
    throw new ReleaseStopped(
      `This run is missing ${missing.join(', ')}.`,
      missing.includes('RULES_PUBLISHING_DATABASE_URL')
        ? 'Add the repository secret RULES_PUBLISHING_DATABASE_URL (Settings, Secrets and variables, Actions). docs/github-actions-publishing.md has the steps.'
        : 'Start it from the Actions tab on GitHub with Run workflow.',
    );
  }
  return names.map((name) => environment[name]);
}

async function connect(connectionString) {
  try {
    const { default: pg } = await import('pg');
    const client = new pg.Client({ connectionString });
    // Without a listener, a connection dropped between queries would end the process before the summary is written.
    client.on('error', () => {});
    await client.connect();
    return client;
  } catch (error) {
    // The driver's own message can name the host and the login, so only its short code is shown.
    throw new ReleaseStopped(
      `The rules database did not accept the connection (${error?.code ?? 'no code given'}).`,
      'Press Run workflow again in a few minutes. If it stops here again, the repository secret RULES_PUBLISHING_DATABASE_URL may be out of date.',
      { cause: error },
    );
  }
}

/** One press of the button, from start to finish. The readers and the waits can be replaced, so a test can press it too. */
export async function pressTheButton({
  environment = process.env, fetchJson = readJson, connectTo = connect, readChanges = changesSince, waiting = {}, liveCheck,
  say = (text) => process.stdout.write(`${workflowCommand('notice', 'Waiting', text)}\n`),
} = {}) {
  const [databaseUrl, token, repository, startedFrom, apiUrl, serverUrl, rulesOrigin] = requiredEnvironment(
    environment,
    'RULES_PUBLISHING_DATABASE_URL', 'GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_SHA', 'GITHUB_API_URL', 'GITHUB_SERVER_URL', 'RULES_API_ORIGIN',
  );
  const readPublishRuns = async () => (await fetchJson(
    `${apiUrl}/repos/${repository}/actions/workflows/${PUBLISH_WORKFLOW}/runs?branch=main&per_page=30`,
    { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
  )).workflow_runs;
  // A database address that cannot be used stops the run now, not after the wait. No connection stays open while waiting.
  await (await connectTo(databaseUrl)).end();
  await waitForPublishing(readPublishRuns, startedFrom, { ...waiting, say });
  const client = await connectTo(databaseUrl);
  try {
    const result = await releaseApprovedRules({
      client,
      startedFrom,
      readPublishRuns,
      readLive: () => fetchJson(`${rulesOrigin}/v1/channels/production`),
      readChanges: (from, to) => readChanges(from, to),
      readCounts: async (from, to) => (await fetchJson(`${rulesOrigin}/v1/releases/${to}/changes?since=${from}`)).counts,
      liveCheck,
    });
    return {
      summary: renderSummary(result, { repositoryUrl: `${serverUrl}/${repository}` }),
      notice: result.alreadyLive ? 'The approved rules were already live. Nothing needed to change.' : `The approved rules are live: ${count(result.released.rules)} rules.`,
    };
  } finally {
    await client.end().catch(() => {});
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const writeSummary = (text) => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text); };
  pressTheButton().then(({ summary, notice }) => {
    writeSummary(summary);
    process.stdout.write(`${workflowCommand('notice', 'Done', notice)}\n`);
  }).catch((error) => {
    const stop = asStop(error);
    writeSummary(renderStopped(stop));
    process.stdout.write(`${workflowCommand('error', HEADINGS[stop.released], `${stop.message} What to do: ${stop.nextStep}`)}\n`);
    process.exitCode = 1;
  });
}
