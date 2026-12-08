// An independent reading of the documented run source digest (ADR-0023 decision 1, DRS-REQ-027 criterion 1), for
// fixtures that write run.tdms themselves and to check what convertRun records.

import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const INPUTS = ['capture.json', 'ring.json', 'frames.jsonl', 'resources.jsonl', 'gpu.json', 'gpu.jsonl'];

async function line(path, name) {
  const info = await stat(path).catch(() => null);
  if (info === null) return `${name}\0-\0absent\n`;
  if (!info.isFile()) return `${name}\0-\0not-a-file\n`;
  const bytes = await readFile(path);
  return `${name}\0${bytes.length}\0${createHash('sha256').update(bytes).digest('hex')}\n`;
}

export async function expectedSourceDigest(runDir) {
  const lines = await Promise.all(INPUTS.map(async (name) => [name, await line(join(runDir, name), name)]));
  const nitraces = join(runDir, 'NITraces');
  const folder = await stat(nitraces).catch(() => null);
  if (folder === null) {
    lines.push(['NITraces/', 'NITraces/\0-\0absent\n']);
  } else if (!folder.isDirectory()) {
    lines.push(['NITraces/', 'NITraces/\0-\0not-a-file\n']);
  } else {
    lines.push(['NITraces/', 'NITraces/\0-\0folder\n']);
    for (const entry of await readdir(nitraces, { withFileTypes: true })) {
      if (entry.isFile()) lines.push([`NITraces/${entry.name}`, await line(join(nitraces, entry.name), `NITraces/${entry.name}`)]);
    }
  }
  lines.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return createHash('sha256').update(`drs-source/v1\n${lines.map(([, text]) => text).join('')}`, 'utf8').digest('hex');
}
