// DRS-REQ-025 / ADR-0022 (#49): the release gate for the laptop's native evidence. A5 (VIEW and REPORT state) and A6
// (screenshots) run only on the DIAdem laptop; their verdicts reach CI as the commit statuses drs/A5 and drs/A6,
// posted by tools/native-evidence.mjs on the exact commit tested. The gate passes only when both are success on the
// commit under release. Missing, failing, pending, bot-posted or other-commit evidence fails it, never skips it.

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_REPO = 'labview-benchmark-actor-plugins/diadem-reviewer-station';
export const DOCS_URL = `https://github.com/${DEFAULT_REPO}/blob/develop/docs/testing/test-plan.md#native-evidence-statuses`;
export const RELEASE_CONTEXTS = Object.freeze({ A5: 'drs/A5', A6: 'drs/A6' });
// Only the gate's end-to-end self-test reads or posts these; they never satisfy the release gate.
export const SELF_TEST_CONTEXTS = Object.freeze({ A5: 'drs/self-test/A5', A6: 'drs/self-test/A6' });
export const GATE_WORKFLOWS = Object.freeze({
  release: '.github/workflows/native-evidence.yml',
  selfTest: '.github/workflows/native-evidence-self-test.yml',
});
export const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;

const VERDICT_WORDS = new Set([
  'pass', 'fail', 'of', 'state', 'files', 'equal', 'differ', 'missing', 'unapproved', 'unreadable', 'images',
  'match', 'same', 'size', 'mismatch', 'over', 'limit', 'px', 'max',
]);
const AGGREGATE_NUMBER = /^(?:0|[1-9][0-9]{0,9})(?:\.[0-9]{4}%)?$/;

export function contextsFor(selfTest = false) {
  return selfTest ? SELF_TEST_CONTEXTS : RELEASE_CONTEXTS;
}

/**
 * Throw unless a status description is a verdict with aggregate numbers only: `pass:` or `fail:`, then words from a
 * fixed vocabulary and numbers. A path, a name, a file name, a run id or a commit id cannot pass.
 */
export function assertSafeDescription(description) {
  if (typeof description !== 'string' || description.length === 0 || description.length > 140) {
    throw new Error('status description must be 1 to 140 characters');
  }
  if (!/^(?:pass|fail): [a-z0-9 .,;:%]+$/.test(description)) {
    throw new Error('status description must start with "pass: " or "fail: " and hold only lower-case words, digits and . , ; : %');
  }
  for (const token of description.split(/[ ,;:]+/)) {
    if (token && !VERDICT_WORDS.has(token) && !AGGREGATE_NUMBER.test(token)) {
      throw new Error('status description holds a token that is neither a verdict word nor an aggregate number');
    }
  }
  return description;
}

/** Throw unless a status payload is one the laptop may post: a known context, a verdict and no link but the docs. */
export function validateStatus(payload, { selfTest = false } = {}) {
  const contexts = Object.values(contextsFor(selfTest));
  if (!payload || typeof payload !== 'object' || Object.keys(payload).sort().join() !== 'context,description,state,target_url') {
    throw new Error('status must have exactly context, state, description and target_url');
  }
  if (!contexts.includes(payload.context)) throw new Error(`status context must be one of ${contexts.join(', ')}`);
  if (payload.state !== 'success' && payload.state !== 'failure') throw new Error('status state must be success or failure');
  assertSafeDescription(payload.description);
  if ((payload.state === 'success') !== payload.description.startsWith('pass: ')) {
    throw new Error('status state and description verdict disagree');
  }
  if (payload.target_url !== '' && payload.target_url !== DOCS_URL) {
    throw new Error(`status target_url must be empty or ${DOCS_URL}`);
  }
  return payload;
}

/** The commit a status was posted on: its `sha` field, else the one in its API `url`. */
export function statusSha(status) {
  if (typeof status?.sha === 'string') return status.sha;
  const match = /\/statuses\/([0-9a-f]{40}|[0-9a-f]{64})$/.exec(status?.url ?? '');
  return match ? match[1] : null;
}

function newest(statuses) {
  // The API lists statuses newest first; created_at decides when both carry one.
  return statuses.reduce((best, status) => {
    const a = Date.parse(best.created_at ?? '');
    const b = Date.parse(status.created_at ?? '');
    return Number.isFinite(a) && Number.isFinite(b) && b > a ? status : best;
  });
}

function safeDescription(description) {
  try {
    return assertSafeDescription(description);
  } catch {
    return null;
  }
}

/**
 * Evaluate the gate for one commit from a list of statuses (each with `context`, `state`, `description`, `sha` or
 * `url`, and optionally `created_at` and `creator`). Returns `{ ok, lines }` with one line per required context.
 */
export function evaluateGate({ sha, statuses, selfTest = false }) {
  const lines = [];
  for (const [check, context] of Object.entries(contextsFor(selfTest))) {
    const own = statuses.filter((status) => status.context === context);
    const here = own.filter((status) => statusSha(status) === sha);
    const post = `run ${check} on the DIAdem laptop from a clean checkout of ${sha} and post it with tools/native-evidence.mjs`;
    if (here.length === 0) {
      const other = own.map(statusSha).find((value) => value && value !== sha);
      lines.push(other
        ? `FAIL ${context}: posted on ${other}, not on ${sha}; evidence counts only on the commit it was taken from: ${post}.`
        : `FAIL ${context}: missing on ${sha}; ${post}.`);
      continue;
    }
    const latest = newest(here);
    const description = safeDescription(latest.description);
    const shown = description ? ` (${description})` : '';
    if (latest.creator?.type === 'Bot') {
      lines.push(`FAIL ${context}: posted by a bot on ${sha}; native evidence comes only from the DIAdem laptop: ${post}.`);
    } else if (latest.state === 'failure' || latest.state === 'error') {
      lines.push(`FAIL ${context}: ${latest.state} on ${sha}${shown}; review the ${check} difference on the laptop, approve a new baseline only after review, then ${post}.`);
    } else if (latest.state !== 'success') {
      lines.push(`FAIL ${context}: ${latest.state} on ${sha}; a pending check is not evidence: ${post}.`);
    } else if (!description?.startsWith('pass: ')) {
      lines.push(`FAIL ${context}: success on ${sha} without a native-evidence verdict; ${post}.`);
    } else {
      lines.push(`PASS ${context}: success on ${sha}${shown}.`);
    }
  }
  return { ok: lines.every((line) => line.startsWith('PASS ')), lines };
}

/** A GitHub REST call; throws on any status but 2xx. */
export async function githubApi(path, { method = 'GET', body, token, fetch: fetchImpl = globalThis.fetch } = {}) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'diadem-reviewer-station-native-evidence',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetchImpl(`https://api.github.com${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`GitHub API ${method} ${path.split('?')[0]} returned HTTP ${response.status}`);
  return response.status === 204 ? null : response.json();
}

/** A token from GH_TOKEN, GITHUB_TOKEN or the GitHub CLI's login, else null (unauthenticated). */
export function resolveToken(env = process.env) {
  if (env.GH_TOKEN) return env.GH_TOKEN;
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  const gh = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  return gh.status === 0 && gh.stdout.trim() ? gh.stdout.trim() : null;
}

async function listStatuses({ repo, sha, token, fetch }) {
  const statuses = [];
  for (let page = 1; page <= 10; page += 1) {
    const batch = await githubApi(`/repos/${repo}/commits/${sha}/statuses?per_page=100&page=${page}`, { token, fetch });
    if (!Array.isArray(batch)) throw new Error('GitHub API returned statuses that are not a list');
    statuses.push(...batch.map((status) => ({ ...status, sha })));
    if (batch.length < 100) break;
  }
  return statuses;
}

/** The statuses of a commit and, when a required context is missing on it, those of its parents. */
export async function collectStatuses({ repo, sha, selfTest = false, token, fetch }) {
  const statuses = await listStatuses({ repo, sha, token, fetch });
  if (Object.values(contextsFor(selfTest)).every((context) => statuses.some((status) => status.context === context))) {
    return statuses;
  }
  const commit = await githubApi(`/repos/${repo}/commits/${sha}`, { token, fetch });
  for (const parent of commit?.parents ?? []) {
    if (typeof parent?.sha === 'string' && COMMIT.test(parent.sha)) {
      statuses.push(...await listStatuses({ repo, sha: parent.sha, token, fetch }));
    }
  }
  return statuses;
}

/** The ids of the latest gate runs on `sha`, one per event and branch, whose last attempt failed. */
export function selectReruns(runs, { sha, workflow }) {
  const latest = new Map();
  for (const run of runs ?? []) {
    if (run?.head_sha !== sha || run.path !== workflow || !['push', 'pull_request'].includes(run.event)) continue;
    // Another label on the pull request starts the self-test workflow only to skip its job; that run read nothing.
    if (run.conclusion === 'skipped') continue;
    const key = `${run.event} ${run.head_branch ?? ''}`;
    const current = latest.get(key);
    if (!current || run.run_number > current.run_number) latest.set(key, run);
  }
  return [...latest.values()]
    .filter((run) => run.status === 'completed' && run.conclusion === 'failure')
    .map((run) => run.id)
    .sort((a, b) => a - b);
}

/** Re-run the failed gate runs of `sha` so that they read the statuses just posted; returns their ids. */
export async function rerunFailedGates({ repo, sha, selfTest = false, token, fetch }) {
  const listing = await githubApi(`/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`, { token, fetch });
  const ids = selectReruns(listing?.workflow_runs, {
    sha, workflow: selfTest ? GATE_WORKFLOWS.selfTest : GATE_WORKFLOWS.release,
  });
  for (const id of ids) {
    await githubApi(`/repos/${repo}/actions/runs/${id}/rerun-failed-jobs`, { method: 'POST', token, fetch });
  }
  return ids;
}

const USAGE = `Usage: node tools/native-evidence-gate.mjs --sha <full commit> [--repo <owner/name>] [--self-test]

Passes only when the commit statuses ${RELEASE_CONTEXTS.A5} and ${RELEASE_CONTEXTS.A6} are success on the commit
(--self-test: ${SELF_TEST_CONTEXTS.A5} and ${SELF_TEST_CONTEXTS.A6}, which are never release evidence).
Exit codes: 0 pass, 1 fail, 2 usage error.`;

export async function main(argv, {
  env = process.env, fetch = globalThis.fetch, stdout = process.stdout, stderr = process.stderr, token,
} = {}) {
  const options = { repo: DEFAULT_REPO, selfTest: false, sha: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-test') options.selfTest = true;
    else if ((arg === '--sha' || arg === '--repo') && i + 1 < argv.length) options[arg.slice(2)] = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      stdout.write(`${USAGE}\n`);
      return 0;
    } else {
      stderr.write(`${USAGE}\n`);
      return 2;
    }
  }
  if (!options.sha || !COMMIT.test(options.sha) || !REPO.test(options.repo)) {
    stderr.write(`${USAGE}\n`);
    return 2;
  }
  const label = options.selfTest ? 'native-evidence gate (self-test contexts, not release evidence)' : 'native-evidence gate';
  const mark = env.GITHUB_ACTIONS === 'true' ? '::error::' : '';
  let result;
  try {
    const statuses = await collectStatuses({
      repo: options.repo, sha: options.sha, selfTest: options.selfTest, token: token ?? resolveToken(env), fetch,
    });
    result = evaluateGate({ sha: options.sha, statuses, selfTest: options.selfTest });
  } catch (error) {
    stdout.write(`${mark}FAIL ${label}: cannot read the commit statuses of ${options.sha} in ${options.repo} (${error.message}); re-run the gate.\n`);
    return 1;
  }
  for (const line of result.lines) stdout.write(`${line.startsWith('FAIL ') ? mark : ''}${line}\n`);
  stdout.write(`${label}: ${result.ok ? 'PASS' : 'FAIL'} on ${options.sha}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
