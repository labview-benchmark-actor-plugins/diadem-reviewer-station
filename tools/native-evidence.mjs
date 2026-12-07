#!/usr/bin/env node
// DRS-REQ-024 / ADR-0021 (#49): post the DIAdem laptop's A5 and A6 verdicts as commit statuses on the exact commit
// tested. A5 compares received VIEW and REPORT state JSON with approved state JSON; A6 compares received screenshots
// with images the operator approved in a6-approval.json. Both directories stay on the laptop, outside every git
// working tree; only the verdict and aggregate numbers are posted. The tool never approves anything itself.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMMIT, DEFAULT_REPO, DOCS_URL, GATE_WORKFLOWS, REPO, contextsFor, githubApi, rerunFailedGates, resolveToken,
  validateStatus,
} from './native-evidence-gate.mjs';
import { decodePng } from './png.mjs';

export const A6_RECORD = 'a6-approval.json';
export const A6_SCHEMA = 'diadem-reviewer-station/a6-approval@1';
export const MAX_FILES = 64;
export const MAX_JSON_BYTES = 16 * 1024 * 1024;
export const MAX_PNG_BYTES = 64 * 1024 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Raised for anything that stops the tool before it posts; nothing has been posted when it is thrown. */
export class Refusal extends Error {}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isInside(child, parent) {
  const rel = relative(parent, child);
  return samePath(child, parent) || (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel));
}

function realDir(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function defaultGit(root) {
  return (args, cwd = root) => {
    const env = { ...process.env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES']) delete env[key];
    const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, windowsHide: true });
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
}

function gitOut(git, args, what) {
  const result = git(args);
  if (result.status !== 0) throw new Refusal(`cannot read ${what} with git ${args.join(' ')}`);
  return result.stdout;
}

/** Refuse unless the checkout is clean and its HEAD is the commit claimed; returns when HEAD last moved (unix s). */
export function checkCheckout({ git, commit }) {
  const head = gitOut(git, ['rev-parse', '--verify', 'HEAD^{commit}'], 'HEAD').trim();
  if (head !== commit) {
    throw new Refusal(`HEAD is ${head}, not the commit claimed (${commit}); check out ${commit} and run the checks again`);
  }
  if (gitOut(git, ['status', '--porcelain', '--untracked-files=all'], 'the working tree status').trim() !== '') {
    throw new Refusal('the working tree has uncommitted or untracked changes; evidence counts only from a clean checkout of the commit claimed');
  }
  const moved = /HEAD@\{(\d+)\}/.exec(gitOut(git, ['log', '-g', '-n', '1', '--date=unix', '--format=%gd', 'HEAD'], 'the HEAD reflog'));
  if (!moved) {
    throw new Refusal('the HEAD reflog is empty, so the tool cannot tell when this commit was checked out; enable core.logAllRefUpdates and check the commit out again');
  }
  return Number(moved[1]);
}

/** Refuse an evidence directory that is missing or inside this checkout, one of its worktrees or any git working tree. */
export function checkEvidenceDir({ git, root, dir, label }) {
  let stats;
  try {
    stats = statSync(dir);
  } catch {
    throw new Refusal(`${label} directory does not exist`);
  }
  if (!stats.isDirectory()) throw new Refusal(`${label} is not a directory`);
  const real = realDir(dir);
  const trees = [realDir(root)];
  for (const line of gitOut(git, ['worktree', 'list', '--porcelain'], 'the worktree list').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) trees.push(realDir(line.slice(9)));
  }
  const inside = git(['rev-parse', '--show-toplevel'], real);
  if (inside.status === 0 && inside.stdout.trim()) trees.push(realDir(inside.stdout.trim()));
  if (trees.some((tree) => isInside(real, tree))) {
    throw new Refusal(`${label} directory is inside a git working tree; keep native evidence on the laptop outside every repository`);
  }
  return real;
}

function listNamed(dir, suffix) {
  const names = new Map();
  const odd = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.endsWith(suffix)) continue;
    const name = entry.name.slice(0, -suffix.length);
    if (NAME.test(name) && entry.isFile()) names.set(name, join(dir, entry.name));
    else odd.push(entry.name);
  }
  // Bounding the counts keeps every posted description within the 140 characters a status allows.
  if (names.size + odd.length > MAX_FILES) throw new Refusal(`an evidence directory holds more than ${MAX_FILES} ${suffix} files`);
  return { names, odd };
}

/** Refuse when a received file was written before HEAD last moved: it cannot come from a run of this checkout. */
export function checkFresh(files, since) {
  for (const file of files) {
    if (Math.floor(statSync(file).mtimeMs / 1000) < since) {
      throw new Refusal(`a received file is older than the checkout of this commit; run the checks again on this commit before posting`);
    }
  }
}

function leaves(value) {
  if (value === null || typeof value !== 'object') return 1;
  const items = Array.isArray(value) ? value : Object.values(value);
  return items.length === 0 ? 1 : items.reduce((sum, item) => sum + leaves(item), 0);
}

/** The number of values that differ between two parsed JSON documents; object key order is ignored. */
export function jsonDifferences(a, b) {
  const objectA = a !== null && typeof a === 'object';
  const objectB = b !== null && typeof b === 'object';
  if (!objectA && !objectB) return a === b ? 0 : 1;
  if (!objectA || !objectB || Array.isArray(a) !== Array.isArray(b)) return Math.max(leaves(a), leaves(b));
  let count = 0;
  if (Array.isArray(a)) {
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      count += i >= a.length ? leaves(b[i]) : i >= b.length ? leaves(a[i]) : jsonDifferences(a[i], b[i]);
    }
    return count;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const inA = Object.hasOwn(a, key);
    const inB = Object.hasOwn(b, key);
    count += inA && inB ? jsonDifferences(a[key], b[key]) : leaves(inA ? a[key] : b[key]);
  }
  return count;
}

function readLimited(file, limit) {
  if (statSync(file).size > limit) throw new Error(`larger than ${limit} bytes`);
  return readFileSync(file);
}

function categories(parts) {
  return parts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`).join(', ');
}

/** Compare A5 state JSON: `<name>.approved.json` in the approved directory against `<name>.received.json`. */
export function compareA5({ approvedDir, receivedDir }) {
  const approved = listNamed(approvedDir, '.approved.json');
  const received = listNamed(receivedDir, '.received.json');
  if (approved.odd.length) throw new Refusal('an approved A5 file has a name that is not letters, digits, _ and -');
  if (approved.names.size === 0) throw new Refusal('the A5 approved directory holds no <name>.approved.json baseline');
  const local = [];
  const counts = { equal: 0, differ: 0, missing: 0, unapproved: 0, unreadable: received.odd.length };
  for (const [name, file] of [...approved.names].sort()) {
    let baseline;
    try {
      baseline = JSON.parse(readLimited(file, MAX_JSON_BYTES).toString('utf8'));
    } catch {
      throw new Refusal(`the approved A5 baseline ${name} is not readable JSON; approve it again`);
    }
    if (!received.names.has(name)) {
      counts.missing += 1;
      local.push(`A5 ${name}: missing`);
      continue;
    }
    let value;
    try {
      value = JSON.parse(readLimited(received.names.get(name), MAX_JSON_BYTES).toString('utf8'));
    } catch {
      counts.unreadable += 1;
      local.push(`A5 ${name}: unreadable`);
      continue;
    }
    const differences = jsonDifferences(baseline, value);
    counts[differences === 0 ? 'equal' : 'differ'] += 1;
    local.push(`A5 ${name}: ${differences === 0 ? 'equal' : `${differences} values differ`}`);
  }
  for (const name of [...received.names.keys()].sort()) {
    if (!approved.names.has(name)) {
      counts.unapproved += 1;
      local.push(`A5 ${name}: unapproved`);
    }
  }
  for (const name of received.odd) local.push(`A5 ${name}: unreadable name`);
  const total = approved.names.size + counts.unapproved + received.odd.length;
  const pass = counts.equal === total;
  const description = pass
    ? `pass: ${total} of ${total} state files equal`
    : `fail: ${counts.equal} of ${total} state files equal; ${categories([
      [counts.differ, 'differ'], [counts.missing, 'missing'], [counts.unapproved, 'unapproved'], [counts.unreadable, 'unreadable'],
    ])}`;
  return { pass, description, local, receivedFiles: [...received.names.values()] };
}

/** Read and check the operator's A6 approval record against the approved images; throws Refusal on any problem. */
export function readA6Record({ approvedDir, names }) {
  let record;
  try {
    record = JSON.parse(readLimited(join(approvedDir, A6_RECORD), MAX_JSON_BYTES).toString('utf8'));
  } catch {
    throw new Refusal(`the A6 approved directory has no readable ${A6_RECORD}; the operator writes it after reviewing the images`);
  }
  const allowed = new Set(['schema', 'approvedBy', 'approvedAt', 'channelTolerance', 'images']);
  if (!record || typeof record !== 'object' || Array.isArray(record) || Object.keys(record).some((key) => !allowed.has(key))) {
    throw new Refusal(`${A6_RECORD} must be an object with only schema, approvedBy, approvedAt, channelTolerance and images`);
  }
  if (record.schema !== A6_SCHEMA) throw new Refusal(`${A6_RECORD} schema must be ${A6_SCHEMA}`);
  if (typeof record.approvedBy !== 'string' || record.approvedBy.trim() === '') {
    throw new Refusal(`${A6_RECORD} must name the operator who approved the images in approvedBy`);
  }
  if (typeof record.approvedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(record.approvedAt) || !Number.isFinite(Date.parse(record.approvedAt))) {
    throw new Refusal(`${A6_RECORD} approvedAt must be an ISO 8601 date and time`);
  }
  const tolerance = record.channelTolerance ?? 0;
  if (!Number.isInteger(tolerance) || tolerance < 0 || tolerance > 255) {
    throw new Refusal(`${A6_RECORD} channelTolerance must be an integer from 0 to 255`);
  }
  const images = record.images;
  if (!images || typeof images !== 'object' || Array.isArray(images)) throw new Refusal(`${A6_RECORD} images must be an object`);
  const listed = Object.keys(images).sort();
  const present = [...names.keys()].sort();
  if (listed.join('\n') !== present.join('\n')) {
    throw new Refusal(`${A6_RECORD} must list exactly the <name>.approved.png images in its directory`);
  }
  const limits = new Map();
  for (const name of listed) {
    const entry = images[name];
    if (!entry || typeof entry !== 'object' || Object.keys(entry).sort().join() !== 'maxDifferentPixels,sha256'
        || typeof entry.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(entry.sha256)
        || !Number.isInteger(entry.maxDifferentPixels) || entry.maxDifferentPixels < 0) {
      throw new Refusal(`${A6_RECORD} images.${name} must be { "sha256": <64 hex>, "maxDifferentPixels": <integer >= 0> }`);
    }
    limits.set(name, { sha256: entry.sha256.toLowerCase(), maxDifferentPixels: entry.maxDifferentPixels });
  }
  return { tolerance, limits };
}

/** The number of pixels whose RGBA channels differ by more than `tolerance`; images must have the same size. */
export function differentPixels(a, b, tolerance = 0) {
  let count = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    if (Math.abs(a.rgba[i] - b.rgba[i]) > tolerance || Math.abs(a.rgba[i + 1] - b.rgba[i + 1]) > tolerance
        || Math.abs(a.rgba[i + 2] - b.rgba[i + 2]) > tolerance || Math.abs(a.rgba[i + 3] - b.rgba[i + 3]) > tolerance) {
      count += 1;
    }
  }
  return count;
}

/** Compare A6 screenshots: `<name>.received.png` against `<name>.approved.png` within the operator's recorded limits. */
export function compareA6({ approvedDir, receivedDir }) {
  const approved = listNamed(approvedDir, '.approved.png');
  const received = listNamed(receivedDir, '.received.png');
  if (approved.odd.length) throw new Refusal('an approved A6 image has a name that is not letters, digits, _ and -');
  if (approved.names.size === 0) throw new Refusal('the A6 approved directory holds no <name>.approved.png image');
  const { tolerance, limits } = readA6Record({ approvedDir, names: approved.names });
  const counts = { match: 0, size: 0, over: 0, missing: 0, unapproved: 0, unreadable: received.odd.length };
  const local = [];
  let pixels = 0;
  let worst = 0;
  for (const [name, file] of [...approved.names].sort()) {
    let baseline;
    try {
      const data = readLimited(file, MAX_PNG_BYTES);
      if (sha256(data) !== limits.get(name).sha256) {
        throw new Refusal(`the approved A6 image ${name} does not match the sha256 in ${A6_RECORD}; the operator must review and record it again`);
      }
      baseline = decodePng(data);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal(`the approved A6 image ${name} cannot be decoded (${error.message})`);
    }
    if (!received.names.has(name)) {
      counts.missing += 1;
      local.push(`A6 ${name}: missing`);
      continue;
    }
    let image;
    try {
      image = decodePng(readLimited(received.names.get(name), MAX_PNG_BYTES));
    } catch (error) {
      counts.unreadable += 1;
      local.push(`A6 ${name}: unreadable (${error.message})`);
      continue;
    }
    if (image.width !== baseline.width || image.height !== baseline.height) {
      counts.size += 1;
      local.push(`A6 ${name}: size ${image.width}x${image.height}, approved ${baseline.width}x${baseline.height}`);
      continue;
    }
    const differ = differentPixels(baseline, image, tolerance);
    pixels += differ;
    worst = Math.max(worst, (differ * 100) / (image.width * image.height));
    const limit = limits.get(name).maxDifferentPixels;
    counts[differ <= limit ? 'match' : 'over'] += 1;
    local.push(`A6 ${name}: ${differ} px differ (limit ${limit})`);
  }
  for (const name of [...received.names.keys()].sort()) {
    if (!approved.names.has(name)) {
      counts.unapproved += 1;
      local.push(`A6 ${name}: unapproved`);
    }
  }
  for (const name of received.odd) local.push(`A6 ${name}: unreadable name`);
  const total = approved.names.size + counts.unapproved + received.odd.length;
  const pass = counts.match === total;
  const numbers = `${pixels} px differ, max ${worst.toFixed(4)}%`;
  const description = pass
    ? `pass: ${total} of ${total} images match; same size; ${numbers}`
    : `fail: ${counts.match} of ${total} images match; ${categories([
      [counts.size, 'size mismatch'], [counts.over, 'over limit'], [counts.missing, 'missing'],
      [counts.unapproved, 'unapproved'], [counts.unreadable, 'unreadable'],
    ])}; ${numbers}`;
  return { pass, description, local, receivedFiles: [...received.names.values()] };
}

const USAGE = `Usage: node tools/native-evidence.mjs --commit <full commit>
         [--a5-approved <dir> --a5-received <dir>] [--a6-approved <dir> --a6-received <dir>]
         [--repo <owner/name>] [--dry-run] [--self-test]

Compares the laptop's native evidence and posts the verdicts as the commit statuses drs/A5 and drs/A6 on the commit,
which must be the clean HEAD of this checkout. Evidence directories must be outside every git working tree.
--dry-run prints the statuses instead of posting them. --self-test uses drs/self-test/A5 and drs/self-test/A6, which
only test the gate and are never release evidence.
Exit codes: 0 every check passed, 1 refused (nothing posted) or posting failed, 2 usage error, 3 a check failed.`;

const VALUE_OPTIONS = ['--commit', '--repo', '--a5-approved', '--a5-received', '--a6-approved', '--a6-received'];

function parseArgs(argv) {
  const options = { repo: DEFAULT_REPO, dryRun: false, selfTest: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (seen.has(arg)) return null;
    seen.add(arg);
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--self-test') options.selfTest = true;
    else if (VALUE_OPTIONS.includes(arg) && i + 1 < argv.length) options[arg.slice(2)] = argv[++i];
    else return null;
  }
  const a5 = Boolean(options['a5-approved']) + Boolean(options['a5-received']);
  const a6 = Boolean(options['a6-approved']) + Boolean(options['a6-received']);
  if (!options.commit || !COMMIT.test(options.commit) || !REPO.test(options.repo) || a5 === 1 || a6 === 1 || a5 + a6 === 0) {
    return null;
  }
  return options;
}

export async function main(argv, {
  env = process.env, fetch = globalThis.fetch, stdout = process.stdout, stderr = process.stderr, root = TOOL_ROOT,
  git = defaultGit(root), token,
} = {}) {
  const options = parseArgs(argv);
  if (options?.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options) {
    stderr.write(`${USAGE}\n`);
    return 2;
  }
  const { commit, repo, dryRun, selfTest } = options;
  const contexts = contextsFor(selfTest);
  let statuses;
  try {
    if (!dryRun && env.CI) throw new Refusal('posting native evidence from CI is not allowed; it comes only from the DIAdem laptop');
    const since = checkCheckout({ git, commit });
    const checks = [];
    if (options['a5-approved']) {
      checks.push(['A5', {
        approvedDir: checkEvidenceDir({ git, root, dir: options['a5-approved'], label: 'the A5 approved' }),
        receivedDir: checkEvidenceDir({ git, root, dir: options['a5-received'], label: 'the A5 received' }),
      }, compareA5]);
    }
    if (options['a6-approved']) {
      checks.push(['A6', {
        approvedDir: checkEvidenceDir({ git, root, dir: options['a6-approved'], label: 'the A6 approved' }),
        receivedDir: checkEvidenceDir({ git, root, dir: options['a6-received'], label: 'the A6 received' }),
      }, compareA6]);
    }
    statuses = checks.map(([check, dirs, compare]) => {
      const result = compare(dirs);
      checkFresh(result.receivedFiles, since);
      for (const line of result.local) stdout.write(`local (stays on this laptop): ${line}\n`);
      return validateStatus({
        context: contexts[check], state: result.pass ? 'success' : 'failure', description: result.description, target_url: DOCS_URL,
      }, { selfTest });
    });
  } catch (error) {
    stdout.write(`REFUSED: ${error instanceof Refusal ? error.message : `unexpected error: ${error.message}`}; nothing was posted.\n`);
    return 1;
  }
  const verdict = statuses.every((status) => status.state === 'success') ? 0 : 3;
  if (dryRun) {
    for (const status of statuses) {
      stdout.write(`dry run: would post to ${repo} on ${commit}: ${JSON.stringify(status)}\n`);
    }
    return verdict;
  }
  const auth = token ?? resolveToken(env);
  if (!auth) {
    stdout.write('REFUSED: no GitHub token (set GH_TOKEN or log in with gh auth login); nothing was posted.\n');
    return 1;
  }
  for (const status of statuses) {
    try {
      await githubApi(`/repos/${repo}/statuses/${commit}`, { method: 'POST', body: status, token: auth, fetch });
    } catch (error) {
      stdout.write(`FAILED to post ${status.context} on ${commit} (${error.message}); statuses before it were posted.\n`);
      return 1;
    }
    stdout.write(`posted ${status.context} ${status.state} on ${commit}: ${status.description}\n`);
  }
  try {
    const ids = await rerunFailedGates({ repo, sha: commit, selfTest, token: auth, fetch });
    stdout.write(ids.length
      ? `re-running failed gate runs ${ids.join(', ')} on ${commit}\n`
      : `no failed gate run on ${commit} to re-run; a gate still running reads the statuses only if re-run after it ends\n`);
  } catch (error) {
    const workflow = selfTest ? GATE_WORKFLOWS.selfTest : GATE_WORKFLOWS.release;
    stdout.write(`could not re-run the gate (${error.message}); re-run the failed ${workflow.split('/').pop()} run on ${commit} with gh run rerun --failed <run id>\n`);
  }
  return verdict;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
