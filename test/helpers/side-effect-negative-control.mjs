// The side-effect guard's negative control (T-027): a file created and removed again inside
// DRS_NEGATIVE_CONTROL_DIR, then two requests to DRS_NEGATIVE_CONTROL_URL (node:http and fetch). Errors are
// swallowed and the exit code stays 0, so only the guard's log or the server shows what happened.
import { rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';

const transient = join(process.env.DRS_NEGATIVE_CONTROL_DIR, 'transient.txt');
const url = process.env.DRS_NEGATIVE_CONTROL_URL;
try {
  await writeFile(transient, 'transient');
  await rm(transient);
} catch { /* denied by the guard */ }
try {
  await new Promise((resolve, reject) => {
    http.get(url, { agent: false }, (response) => response.resume().on('end', resolve)).on('error', reject);
  });
} catch { /* denied by the guard */ }
try {
  await (await fetch(url, { headers: { connection: 'close' } })).text();
} catch { /* denied by the guard */ }
