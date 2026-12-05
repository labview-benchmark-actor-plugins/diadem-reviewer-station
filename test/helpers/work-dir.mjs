// A scratch folder per test under test/.runs (gitignored), removed with its permissions restored. Test files run
// in parallel, so each gets its own folder; test/.work belongs to dett-limits.test.mjs.

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNS = join(dirname(fileURLToPath(import.meta.url)), '..', '.runs');

function makeWritable(path) {
  let info;
  try {
    info = statSync(path);
  } catch {
    return;
  }
  chmodSync(path, info.isDirectory() ? 0o755 : 0o644);
  if (info.isDirectory()) for (const name of readdirSync(path)) makeWritable(join(path, name));
}

/** Make a scratch folder; `remove()` deletes it. */
export function workDir(label) {
  const dir = join(RUNS, `${label}-${process.pid}-${randomBytes(4).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    remove() {
      makeWritable(dir);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
