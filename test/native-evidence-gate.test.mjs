import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DOCS_URL, GATE_WORKFLOWS, RELEASE_CONTEXTS, SELF_TEST_CONTEXTS, assertSafeDescription, evaluateGate, main,
  rerunFailedGates, selectReruns, validateStatus,
} from '../tools/native-evidence-gate.mjs';

const SHA = 'a'.repeat(64);
const PARENT = 'b'.repeat(64);
const OLD = 'c'.repeat(40);

function status(context, state = 'success', extra = {}) {
  return {
    context, state, sha: SHA, created_at: '2026-12-07T10:00:00Z', creator: { type: 'User' },
    description: state === 'success' ? 'pass: 2 of 2 state files equal' : 'fail: 1 of 2 state files equal; 1 differ',
    ...extra,
  };
}

const both = () => [status(RELEASE_CONTEXTS.A5), status(RELEASE_CONTEXTS.A6, 'success', {
  description: 'pass: 2 of 2 images match; same size; 0 px differ, max 0.0000%',
})];

test('the gate passes only with success on drs/A5 and drs/A6 on the commit itself', () => {
  const result = evaluateGate({ sha: SHA, statuses: both() });
  assert.equal(result.ok, true);
  assert.deepEqual(result.lines, [
    `PASS drs/A5: success on ${SHA} (pass: 2 of 2 state files equal).`,
    `PASS drs/A6: success on ${SHA} (pass: 2 of 2 images match; same size; 0 px differ, max 0.0000%).`,
  ]);
});

test('missing, failing, pending, other-commit, bot and verdict-less evidence each fail with one actionable line', () => {
  const cases = [
    ['both missing', [], [/^FAIL drs\/A5: missing on a{64}; run A5 on the DIAdem laptop .*tools\/native-evidence\.mjs\.$/,
      /^FAIL drs\/A6: missing on a{64}; run A6 on the DIAdem laptop/]],
    ['only A5', [status(RELEASE_CONTEXTS.A5)], [/^PASS drs\/A5/, /^FAIL drs\/A6: missing on a{64}/]],
    ['A6 failure', [status(RELEASE_CONTEXTS.A5), status(RELEASE_CONTEXTS.A6, 'failure')],
      [/^PASS drs\/A5/, /^FAIL drs\/A6: failure on a{64} \(fail: 1 of 2 state files equal; 1 differ\); review the A6 difference/]],
    ['A5 error', [status(RELEASE_CONTEXTS.A5, 'error', { description: 'boom' }), both()[1]],
      [/^FAIL drs\/A5: error on a{64}; review the A5 difference/, /^PASS drs\/A6/]],
    ['A5 pending', [status(RELEASE_CONTEXTS.A5, 'pending', { description: null }), both()[1]],
      [/^FAIL drs\/A5: pending on a{64}; a pending check is not evidence/, /^PASS drs\/A6/]],
    ['wrong commit', both().map((s) => ({ ...s, sha: PARENT })),
      [/^FAIL drs\/A5: posted on b{64}, not on a{64}; evidence counts only on the commit it was taken from/,
        /^FAIL drs\/A6: posted on b{64}, not on a{64}/]],
    ['bot', [status(RELEASE_CONTEXTS.A5, 'success', { creator: { type: 'Bot' } }), both()[1]],
      [/^FAIL drs\/A5: posted by a bot on a{64}; native evidence comes only from the DIAdem laptop/, /^PASS drs\/A6/]],
    ['no verdict', [status(RELEASE_CONTEXTS.A5, 'success', { description: 'looks fine to me' }), both()[1]],
      [/^FAIL drs\/A5: success on a{64} without a native-evidence verdict/, /^PASS drs\/A6/]],
    ['self-test only', both().map((s) => ({ ...s, context: s.context.replace('drs/', 'drs/self-test/') })),
      [/^FAIL drs\/A5: missing/, /^FAIL drs\/A6: missing/]],
  ];
  for (const [name, statuses, expected] of cases) {
    const result = evaluateGate({ sha: SHA, statuses });
    assert.equal(result.ok, false, name);
    assert.equal(result.lines.length, 2, name);
    expected.forEach((pattern, i) => assert.match(result.lines[i], pattern, name));
  }
});

test('the newest status on the commit decides, and the commit is read from the status url', () => {
  const url = (sha) => `https://api.github.com/repos/o/n/statuses/${sha}`;
  const fixed = [
    { ...status(RELEASE_CONTEXTS.A5), sha: undefined, url: url(SHA), created_at: '2026-12-07T11:00:00Z' },
    { ...status(RELEASE_CONTEXTS.A5, 'failure'), sha: undefined, url: url(SHA), created_at: '2026-12-07T10:00:00Z' },
    both()[1],
  ];
  assert.equal(evaluateGate({ sha: SHA, statuses: fixed }).ok, true);
  const regressed = [fixed[1], { ...fixed[0], created_at: '2026-12-07T09:00:00Z' }, both()[1]];
  assert.match(evaluateGate({ sha: SHA, statuses: regressed }).lines[0], /^FAIL drs\/A5: failure/);
});

test('self-test mode reads only the self-test contexts', () => {
  const selfTest = both().map((s) => ({ ...s, context: s.context.replace('drs/', 'drs/self-test/') }));
  assert.deepEqual(Object.values(SELF_TEST_CONTEXTS), ['drs/self-test/A5', 'drs/self-test/A6']);
  assert.equal(evaluateGate({ sha: SHA, statuses: selfTest, selfTest: true }).ok, true);
  const result = evaluateGate({ sha: SHA, statuses: both(), selfTest: true });
  assert.equal(result.ok, false);
  assert.match(result.lines[0], /^FAIL drs\/self-test\/A5: missing/);
});

test('a status description may hold only a verdict and aggregate numbers', () => {
  for (const ok of [
    'pass: 3 of 3 state files equal',
    'fail: 1 of 4 state files equal; 1 differ, 1 missing, 1 unreadable',
    'pass: 2 of 2 images match; same size; 17 px differ, max 0.0123%',
    'fail: 0 of 64 images match; 64 size mismatch; 0 px differ, max 0.0000%',
  ]) assert.equal(assertSafeDescription(ok), ok);
  for (const leak of [
    'pass: c:\\users\\operator\\evidence', 'pass: view.received.json differ', 'pass: run 1796629651 ok',
    'pass: 3 of 3 state files equal for sergio', `pass: ${'a'.repeat(64)}`, 'ok: 3 of 3 state files equal',
    'Pass: 3 of 3 state files equal', 'pass: see https://example.com', 'pass: 1 px differ, max 1.5%',
    `pass: ${'1 '.repeat(70)}`, 'pass: 3 of 3 state files equal\nsecret', 'pass: 01 of 1 state files equal', '',
  ]) assert.throws(() => assertSafeDescription(leak), /status description/, leak);
});

test('a status payload must use a known context, a verdict state and no link but the docs', () => {
  const good = { context: 'drs/A5', state: 'success', description: 'pass: 1 of 1 state files equal', target_url: DOCS_URL };
  assert.equal(validateStatus(good), good);
  assert.equal(validateStatus({ ...good, target_url: '' }).target_url, '');
  assert.throws(() => validateStatus({ ...good, target_url: 'https://example.com/run' }), /target_url/);
  assert.throws(() => validateStatus({ ...good, context: 'drs/self-test/A5' }), /context must be one of drs\/A5, drs\/A6/);
  assert.throws(() => validateStatus(good, { selfTest: true }), /context must be one of drs\/self-test\/A5/);
  assert.throws(() => validateStatus({ ...good, state: 'pending' }), /state must be success or failure/);
  assert.throws(() => validateStatus({ ...good, state: 'failure' }), /disagree/);
  assert.throws(() => validateStatus({ ...good, run: 'x' }), /exactly context/);
});

test('the gate re-runs only the latest failed gate run per event and branch, past a skipped one', () => {
  const run = (id, extra) => ({
    id, run_number: id, head_sha: SHA, path: GATE_WORKFLOWS.release, event: 'pull_request', head_branch: 'release',
    status: 'completed', conclusion: 'failure', ...extra,
  });
  const runs = [
    run(1), run(2),
    run(3, { event: 'push', head_branch: 'main', conclusion: 'success' }),
    run(4, { event: 'push', head_branch: 'v0.2.0' }),
    run(5, { path: GATE_WORKFLOWS.selfTest }),
    run(6, { head_sha: PARENT }),
    run(7, { event: 'workflow_dispatch' }),
    run(8, { event: 'push', head_branch: 'develop', status: 'in_progress', conclusion: null }),
    run(9, { path: GATE_WORKFLOWS.selfTest, conclusion: 'skipped' }),
  ];
  assert.deepEqual(selectReruns(runs, { sha: SHA, workflow: GATE_WORKFLOWS.release }), [2, 4]);
  assert.deepEqual(selectReruns(runs, { sha: SHA, workflow: GATE_WORKFLOWS.selfTest }), [5]);
});

function fakeGitHub(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const path = url.replace('https://api.github.com', '');
    calls.push({ method: init.method ?? 'GET', path, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.authorization });
    const route = routes.find(([pattern]) => pattern.test(path));
    const [status, body] = route ? route[1](path, init) : [404, {}];
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetch, calls };
}

function output() {
  const chunks = [];
  return { write: (text) => chunks.push(text), text: () => chunks.join('') };
}

test('the gate command fails on missing evidence and names the commit it was posted on instead', async () => {
  const api = fakeGitHub([
    [new RegExp(`/commits/${SHA}/statuses`), () => [200, []]],
    [new RegExp(`/commits/${PARENT}/statuses`), () => [200, both().map((s) => ({ ...s, sha: undefined }))]],
    [new RegExp(`/commits/${SHA}$`), () => [200, { parents: [{ sha: PARENT }] }]],
  ]);
  const stdout = output();
  const code = await main(['--sha', SHA, '--repo', 'o/n'], { env: { GITHUB_ACTIONS: 'true' }, fetch: api.fetch, stdout, token: 't' });
  assert.equal(code, 1);
  const lines = stdout.text().trim().split('\n');
  assert.match(lines[0], new RegExp(`^::error::FAIL drs/A5: posted on ${PARENT}, not on ${SHA}`));
  assert.match(lines[1], new RegExp(`^::error::FAIL drs/A6: posted on ${PARENT}, not on ${SHA}`));
  assert.equal(lines[2], `native-evidence gate: FAIL on ${SHA}`);
  assert.ok(api.calls.every((call) => call.method === 'GET' && call.auth === 'Bearer t'));
});

test('the gate command passes with both statuses and fails closed when the API cannot be read', async () => {
  const pages = [];
  const passing = fakeGitHub([[/\/statuses\?/, (path) => {
    pages.push(path);
    return [200, path.endsWith('&page=1') ? [...both(), ...Array.from({ length: 98 }, () => status('other/ci'))] : []];
  }]]);
  const stdout = output();
  assert.equal(await main(['--sha', SHA], { env: {}, fetch: passing.fetch, stdout, token: 't' }), 0);
  assert.match(stdout.text(), new RegExp(`native-evidence gate: PASS on ${SHA}\\n$`));
  assert.deepEqual(pages.map((p) => p.split('?')[1]), ['per_page=100&page=1', 'per_page=100&page=2']);

  const broken = fakeGitHub([[/./, () => [500, {}]]]);
  const failed = output();
  assert.equal(await main(['--sha', SHA], { env: {}, fetch: broken.fetch, stdout: failed, token: 't' }), 1);
  assert.match(failed.text(), /^FAIL native-evidence gate: cannot read the commit statuses .* \(GitHub API GET .* returned HTTP 500\); re-run the gate\.\n$/);

  const usage = output();
  assert.equal(await main(['--sha', 'abc1234'], { stderr: usage, token: 't' }), 2);
  assert.equal(await main(['--sha', SHA, '--context', 'drs/A5'], { stderr: usage, token: 't' }), 2);
});

test('re-running the gate posts rerun-failed-jobs for the selected runs only', async () => {
  const api = fakeGitHub([
    [/\/actions\/runs\?head_sha=/, () => [200, { workflow_runs: [
      { id: 11, run_number: 3, head_sha: OLD, path: GATE_WORKFLOWS.selfTest, event: 'pull_request', head_branch: 'f', status: 'completed', conclusion: 'failure' },
      { id: 12, run_number: 4, head_sha: OLD, path: GATE_WORKFLOWS.release, event: 'pull_request', head_branch: 'f', status: 'completed', conclusion: 'failure' },
    ] }]],
    [/\/rerun-failed-jobs$/, () => [201, {}]],
  ]);
  assert.deepEqual(await rerunFailedGates({ repo: 'o/n', sha: OLD, selfTest: true, token: 't', fetch: api.fetch }), [11]);
  assert.deepEqual(api.calls.map((c) => `${c.method} ${c.path}`), [
    `GET /repos/o/n/actions/runs?head_sha=${OLD}&per_page=100`, 'POST /repos/o/n/actions/runs/11/rerun-failed-jobs',
  ]);
});
