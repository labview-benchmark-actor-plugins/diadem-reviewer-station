// The side-effect guard's negative control (T-027): a file created and removed again inside
// DRS_NEGATIVE_CONTROL_DIR, its file kept.txt made read-only through a handle opened for reading, then two requests
// to DRS_NEGATIVE_CONTROL_URL (node:http and fetch). Errors are swallowed and the exit code stays 0, so only the
// guard's log, the file's mode or the server shows what happened.
import { open, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';

const transient = join(process.env.DRS_NEGATIVE_CONTROL_DIR, 'transient.txt');
const url = process.env.DRS_NEGATIVE_CONTROL_URL;
try {
  await writeFile(transient, 'transient');
  await rm(transient);
} catch { /* denied by the guard */ }
const handle = await open(join(process.env.DRS_NEGATIVE_CONTROL_DIR, 'kept.txt'), 'r');
try {
  await handle.chmod(0o444);
} catch { /* denied by the guard */ } finally {
  await handle.close();
}
try {
  await new Promise((resolve, reject) => {
    http.get(url, { agent: false }, (response) => response.resume().on('end', resolve)).on('error', reject);
  });
} catch { /* denied by the guard */ }
try {
  await (await fetch(url, { headers: { connection: 'close' } })).text();
} catch { /* denied by the guard */ }
