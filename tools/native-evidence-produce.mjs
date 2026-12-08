// DRS-REQ-025 / ADR-0022 (#49): the laptop side of the A5 and A6 received files. tools/native-evidence-produce.ps1
// runs `preflight` before it contacts DIAdem and `finalize` after diadem/evidence.vbs has written its staging folder:
//
//   node tools/native-evidence-produce.mjs preflight --a5-received <dir> --a6-received <dir> [--forbid <path>]...
//   node tools/native-evidence-produce.mjs finalize --commit <sha> --staging <dir> --a5-received <dir> --a6-received <dir> [--forbid <path>]...
//
// Both refuse, with one line and nothing written, as tools/native-evidence.mjs refuses to post: a checkout with
// changes or untracked files, a received directory that is missing or inside a git working tree, an output name that
// breaks the name rule, a received directory that already holds received files, and one that is a --forbid path (the
// run folder and station root) or inside one. finalize refuses a staging file older than the checkout, turns each
// state-*.txt into canonical JSON (sorted keys, two-space indent, LF), refuses a value that names a local path, checks
// both PNG files decode, and writes:
//
//   <a5>/diadem-open.received.json  <a5>/diadem-mid.received.json  <a6>/view.received.png  <a6>/report-e5.received.png
//
// Exit codes: 0 written (or preflight passed), 1 refused, 2 usage.

import { spawnSync } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMIT } from './native-evidence-gate.mjs';
import { Refusal, checkCheckout, checkEvidenceDir, checkFresh } from './native-evidence.mjs';
import { decodePng } from './png.mjs';

export const STATE_SCHEMA = 'diadem-reviewer-station/a5-state@1';
// A5 state files by name, with the cursor position each is taken at (diadem/evidence.vbs).
export const A5_OUTPUTS = { 'diadem-open': 'open', 'diadem-mid': 'mid' };
// A6 images by name, with the file diadem/evidence.vbs exports.
export const A6_OUTPUTS = { view: 'view.png', 'report-e5': 'report-e5.png' };
export const STAGING_FILES = [...Object.values(A5_OUTPUTS).map((position) => `state-${position}.txt`), ...Object.values(A6_OUTPUTS)];
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const RECEIVED = /\.received\.(json|png)$/i;
const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?$/i;
const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function defaultGit(root) {
  return (args, cwd = root) => {
    const env = { ...process.env };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES']) delete env[key];
    const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, windowsHide: true });
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
}

/** Refuse an output name that tools/native-evidence.mjs would not read as evidence. */
export function checkNames(names) {
  for (const name of names) {
    if (!NAME.test(name)) {
      throw new Refusal(`the output name "${name}" breaks the name rule (a letter or digit, then letters, digits, "-" or "_")`);
    }
  }
}

/**
 * Every check that comes before DIAdem is contacted; returns HEAD, when HEAD last moved (checkCheckout) and the two
 * received directories' real paths. `inputs` are the run folder and station root: a received directory equal to or
 * inside one, by real path (so a junction counts), is refused.
 */
export function preflight({ git, root, a5, a6, a5Names = Object.keys(A5_OUTPUTS), a6Names = Object.keys(A6_OUTPUTS), commit, inputs = [] }) {
  checkNames([...a5Names, ...a6Names]);
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}']);
  if (head.status !== 0) throw new Refusal('cannot read HEAD with git rev-parse');
  const sha = commit ?? head.stdout.trim();
  const since = checkCheckout({ git, commit: sha });
  const dirs = {
    a5: checkEvidenceDir({ git, root, dir: a5, label: 'the A5 received' }),
    a6: checkEvidenceDir({ git, root, dir: a6, label: 'the A6 received' }),
  };
  const owned = inputs.filter(Boolean).map(realPath);
  for (const [label, dir] of [['A5', dirs.a5], ['A6', dirs.a6]]) {
    if (owned.some((input) => isInside(dir, input))) {
      throw new Refusal(`the ${label} received directory is the run folder or station root or inside one; keep received files apart from both`);
    }
    if (readdirSync(dir).some((name) => RECEIVED.test(name))) {
      throw new Refusal(`the ${label} received directory already holds received files; give an empty directory for each run`);
    }
  }
  return { head: sha, since, ...dirs };
}

function realPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || !(isAbsolute(rel) || rel === '..' || /^\.\.[\\/]/.test(rel));
}

function unhex(text) {
  if (!/^(?:[0-9A-F]{4})*$/.test(text)) throw new Refusal('a state value is not UTF-16 hex');
  return String.fromCharCode(...(text.match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)));
}

function place(target, path, value) {
  const keys = [];
  for (const part of path.split('.')) {
    const match = /^([A-Za-z0-9_]+)((?:\[\d+\])*)$/.exec(part);
    if (!match) throw new Refusal(`a state path is not valid: ${path}`);
    keys.push(match[1], ...[...match[2].matchAll(/\[(\d+)\]/g)].map((index) => Number(index[1])));
  }
  let node = target;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const last = i === keys.length - 1;
    if (typeof key === 'number' && (!Array.isArray(node) || key > node.length)) throw new Refusal(`a state path skips an index: ${path}`);
    if (typeof key === 'string' && (Array.isArray(node) || node === null || typeof node !== 'object')) throw new Refusal(`a state path is not valid: ${path}`);
    if (last) {
      if (Object.hasOwn(node, key)) throw new Refusal(`a state path is given twice: ${path}`);
      node[key] = value;
    } else {
      if (!Object.hasOwn(node, key)) node[key] = typeof keys[i + 1] === 'number' ? [] : {};
      node = node[key];
    }
  }
}

/** JSON with every object's keys sorted, two-space indent and a final LF: the same value gives the same bytes. */
export function canonicalJson(value) {
  const sort = (item) => {
    if (Array.isArray(item)) return item.map(sort);
    if (item !== null && typeof item === 'object') {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, sort(item[key])]));
    }
    return item;
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

const lower = (text) => text.replaceAll('/', '\\').toLowerCase();

const WEB_URL = /\b(?:https?|ftps?|wss?):\/\/(?![\\/])[^\s\\]*/gi;

/**
 * One state-*.txt of diadem/evidence.vbs as a value. Refuses any line it cannot read, a picture or image that is not
 * a bare file name, a text holding a drive path (C:\ or C:/, its letter not after a letter or digit, so a URL such as
 * https://host/ is not one) anywhere, a text holding two or more separators in a row in any mix of \ and / (Windows
 * takes \\server, //server, \/server and /\server as UNC), and a text holding one of the local paths given (the
 * staging and received folders and the checkout), which differ between laptops and runs. The one exception is a web
 * URL: http, https, ftp, ftps, ws or wss at a word boundary, then exactly "://" and the rest of the URL up to a space
 * or backslash, so its "//" and any "//" later in its path are allowed; file: URLs are refused. A library-qualified
 * VI name such as Lib.lvlib:Foo.vi is not a path.
 */
export function parseState(text, localPaths = []) {
  // win32.normalize keeps a drive or UNC path absolute on any platform, where resolve() would prefix a POSIX cwd.
  const forbidden = localPaths.filter(Boolean)
    .map((path) => lower(win32.isAbsolute(path) ? win32.normalize(path) : resolve(path)).replace(/\\+$/, ''));
  const state = {};
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line === '') continue;
    const [path, kind, raw, ...rest] = line.split('\t');
    if (rest.length || raw === undefined) throw new Refusal('a state line does not have three fields');
    let value;
    if (kind === 's') {
      value = unhex(raw);
      if (/(?:^|\.)(?:picture|image)$/.test(path) && /[\\/:]/.test(value)) {
        throw new Refusal(`the state value at ${path} is not a bare file name; evidence never names a local path`);
      }
      if (/(?<![A-Za-z0-9])[A-Za-z]:[\\/]/.test(value) || /[\\/]{2}/.test(value.replace(WEB_URL, ''))
        || forbidden.some((local) => lower(value).includes(local))) {
        throw new Refusal(`the state value at ${path} holds a local path; evidence never names a local path`);
      }
    } else if (kind === 'n') {
      if (!NUMBER.test(raw) || !Number.isFinite(Number(raw))) throw new Refusal(`the state value at ${path} is not a number`);
      value = Number(raw);
    } else if (kind === 'b') {
      if (raw !== 'True' && raw !== 'False') throw new Refusal(`the state value at ${path} is not True or False`);
      value = raw === 'True';
    } else if (kind === 'z') {
      value = null;
    } else {
      throw new Refusal(`the state value at ${path} has an unknown kind`);
    }
    place(state, path, value);
  }
  if (state.schema !== STATE_SCHEMA) throw new Refusal(`a state file is not ${STATE_SCHEMA}`);
  return state;
}

/** Writes one output of finalize, never over an existing file. */
export function writeOutput(output) {
  if (output.source) copyFileSync(output.source, output.target, 1 /* COPYFILE_EXCL */);
  else writeFileSync(output.target, output.data, { flag: 'wx' });
}

/**
 * Turn the staging folder into the received files. The checks of preflight run again first; every output is made in
 * memory before the first is written, and a failed write removes what this call wrote. A staging file older than the
 * checkout of HEAD is refused, as tools/native-evidence.mjs refuses a stale received file. `localPaths` are the run
 * folder and station root (preflight's `inputs`). `write` (tests only) writes one output.
 */
export function finalize({ git, root, staging, a5, a6, commit, localPaths = [], write = writeOutput }) {
  const dirs = preflight({ git, root, a5, a6, commit, inputs: localPaths });
  const present = new Set(readdirSync(staging));
  const missing = STAGING_FILES.filter((name) => !present.has(name));
  if (missing.length) throw new Refusal(`DIAdem did not write ${missing.join(', ')}`);
  try {
    checkFresh(STAGING_FILES.map((name) => join(staging, name)), dirs.since);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    throw new Refusal('a staging file is older than the checkout of this commit; run the producer again on this commit');
  }
  const outputs = [];
  for (const [name, position] of Object.entries(A5_OUTPUTS)) {
    const state = parseState(readFileSync(join(staging, `state-${position}.txt`), 'utf16le'), [...localPaths, staging, a5, a6, root, dirs.a5, dirs.a6]);
    if (state.position !== position) throw new Refusal(`state-${position}.txt is of the position ${state.position}`);
    outputs.push({ target: join(dirs.a5, `${name}.received.json`), data: canonicalJson(state) });
  }
  for (const [name, file] of Object.entries(A6_OUTPUTS)) {
    const source = join(staging, file);
    try {
      decodePng(readFileSync(source));
    } catch (error) {
      throw new Refusal(`${file} is not a PNG this tool can read (${error.message})`);
    }
    outputs.push({ target: join(dirs.a6, `${name}.received.png`), source });
  }
  const written = [];
  let current = null;
  try {
    for (const output of outputs) {
      current = output.target;
      write(output);
      written.push(current);
      current = null;
    }
  } catch (error) {
    // A write that failed part-way may have left its file; with EEXIST the file was there before and is not ours.
    if (current !== null && error.code !== 'EEXIST') written.push(current);
    for (const file of written) rmSync(file, { force: true });
    throw new Refusal(`a received file could not be written (${error.code ?? error.message}); nothing was kept`);
  }
  return { head: dirs.head, files: written };
}

const USAGE = [
  'Usage: node tools/native-evidence-produce.mjs preflight --a5-received <dir> --a6-received <dir> [--forbid <path>]...',
  '       node tools/native-evidence-produce.mjs finalize --commit <sha> --staging <dir> --a5-received <dir> --a6-received <dir> [--forbid <path>]...',
].join('\n');

function parseArgs(argv) {
  const [action, ...rest] = argv;
  if (action !== 'preflight' && action !== 'finalize') return null;
  const allowed = action === 'finalize' ? ['--commit', '--staging', '--a5-received', '--a6-received'] : ['--a5-received', '--a6-received'];
  const options = { action, forbid: [] };
  for (let i = 0; i < rest.length; i += 2) {
    if (i + 1 >= rest.length) return null;
    if (rest[i] === '--forbid') {
      options.forbid.push(rest[i + 1]);
      continue;
    }
    if (!allowed.includes(rest[i]) || options[rest[i].slice(2)] !== undefined) return null;
    options[rest[i].slice(2)] = rest[i + 1];
  }
  if (allowed.some((name) => !options[name.slice(2)])) return null;
  if (action === 'finalize' && !COMMIT.test(options.commit)) return null;
  return options;
}

export function main(argv, { stdout = process.stdout, stderr = process.stderr, root = TOOL_ROOT, git = defaultGit(root) } = {}) {
  const options = parseArgs(argv);
  if (!options) {
    stderr.write(`${USAGE}\n`);
    return 2;
  }
  try {
    if (options.action === 'preflight') {
      const { head } = preflight({ git, root, a5: options['a5-received'], a6: options['a6-received'], inputs: options.forbid });
      stdout.write(`preflight passed on ${head}\n`);
    } else {
      const { files } = finalize({
        git, root, staging: options.staging, a5: options['a5-received'], a6: options['a6-received'], commit: options.commit,
        localPaths: options.forbid,
      });
      stdout.write(`wrote ${files.length} received files on ${options.commit}\n`);
    }
  } catch (error) {
    stdout.write(`REFUSED: ${error instanceof Refusal ? error.message : `unexpected error: ${error.message}`}; nothing was written.\n`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
