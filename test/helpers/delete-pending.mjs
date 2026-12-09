// The real path Windows gives a file deleted while realpath held it open (#109): NTFS moves a file deleted with POSIX
// semantics to `<volume>\$Extend\$Deleted` until its last handle closes. These helpers give such a real path for chosen
// paths through the converter's test-replaceable calls (node:fs/promises, and node:os platform, which its
// delete-pending rule reads), so the rule is tested on any platform.

import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { parse } from 'node:path';

/** A real path under `$Extend\$Deleted` on the volume of `path`. */
export const deletedPath = (path) => `${parse(path).root}$Extend\\$Deleted\\0011000000003F2A`;

/** Whether `path` is under `$Extend` at its root, where DRS must never look. */
export const underExtend = (path) => /^\$extend(?:[\\/]|$)/i.test(path.slice(parse(path).root.length));

const CALLS = ['lstat', 'realpath', 'readlink', 'readdir'];

/**
 * Runs `body` with os.platform giving win32 while each realpath of a path that `pending(path)` accepts gives
 * deletedPath, and each lstat of a path that `lstatAs(path)` maps gives the lstat of the path it maps to (a file there
 * while it is deleted). `spy(call, path)` runs first for each lstat, realpath, readlink and readdir, and may throw.
 * Resolves to `{ outcome, inspected }`: what `body` resolved to or the error it threw, and each call made on a path
 * under `$Extend`.
 */
export async function withDeletePending({ pending = () => false, lstatAs = () => undefined, spy = () => {} }, body) {
  const inspected = [];
  const originals = Object.fromEntries(CALLS.map((name) => [name, fsPromises[name]]));
  const platform = os.platform;
  for (const name of CALLS) {
    fsPromises[name] = async (path, ...rest) => {
      const at = String(path);
      if (underExtend(at)) inspected.push(`${name} ${at}`);
      spy(name, at);
      if (name === 'realpath' && pending(at)) return deletedPath(at);
      const as = name === 'lstat' ? lstatAs(at) : undefined;
      return originals[name](as ?? path, ...rest);
    };
  }
  os.platform = () => 'win32';
  syncBuiltinESMExports();
  try {
    const outcome = await body().then((value) => value, (error) => error);
    return { outcome, inspected };
  } finally {
    Object.assign(fsPromises, originals);
    os.platform = platform;
    syncBuiltinESMExports();
  }
}

/**
 * Preloaded into a tool (`node --import PENDING_PRELOAD tool.mjs`): os.platform gives win32 and the realpath of each
 * path in the JSON list DRS_TEST_PENDING gives deletedPath.
 */
export const PENDING_PRELOAD = `data:text/javascript,${encodeURIComponent(`
import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { parse } from 'node:path';
const pending = new Set(JSON.parse(process.env.DRS_TEST_PENDING));
const realpath = fsPromises.realpath;
fsPromises.realpath = async (path, ...rest) => (pending.has(String(path)) ? (${deletedPath})(String(path)) : realpath(path, ...rest));
os.platform = () => 'win32';
syncBuiltinESMExports();
`)}`;

/** Runs `body(label, ...rest)` for each case `[label, ...rest]`, then fails naming every case that failed, not only the first. */
export async function eachCase(cases, body) {
  const failed = [];
  for (const [label, ...rest] of cases) {
    try {
      await body(label, ...rest);
    } catch (error) {
      failed.push(`${label}: ${String(error?.message ?? error).split('\n')[0]}`);
    }
  }
  assert.deepEqual(failed, [], 'each case');
}
