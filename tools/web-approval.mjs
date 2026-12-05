import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyApproval } from '../test/helpers/approvals.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const name = 'web-drs-req-020';
const url = 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/wiki/DRS-REQ-020';
const scope = '.markdown-body';
const artifacts = join(root, 'test', 'approvals', `${name}.received`);

export function checkWebApproval(run) {
  for (const ext of ['diff.txt', 'png']) rmSync(`${artifacts}.${ext}`, { force: true });
  try {
    run(['open', url]);
    const snapshot = run(['snapshot', '-s', scope]);
    try {
      verifyApproval(null, name, snapshot, { kind: 'web-text' });
    } catch (error) {
      writeFileSync(`${artifacts}.diff.txt`, `${error.message}\n`);
      try {
        console.log(run(['screenshot', '--if-changed', scope, `${artifacts}.png`]));
      } catch (captureError) {
        console.error(`Screenshot failed: ${captureError.message}`);
      }
      throw error;
    }
  } finally {
    run(['close']);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const session = process.env.WEB_APPROVAL_SESSION || `web-approval-${randomUUID()}`;
  const run = (args) => execFileSync('agent-browser', [
    '--session', session, '--allowed-domains', 'github.com', ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  checkWebApproval(run);
}
