import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyApproval } from '../test/helpers/approvals.mjs';
import { pixelDigest, renderer } from './web-pixels.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const name = 'web-drs-req-020';
const url = 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/wiki/DRS-REQ-020';
const scope = '.markdown-body';
const artifacts = join(root, 'test', 'approvals', `${name}.received`);
const visual = join(root, 'test', 'approvals', `${name}-pixels`);

function approvedDigest() {
  const approved = JSON.parse(readFileSync(`${visual}.approved.json`, 'utf8'));
  const textHash = createHash('sha256').update(readFileSync(join(root, 'test', 'approvals', `${name}.approved.txt`))).digest('hex');
  if (approved.textSha256 !== textHash || approved.format !== 'rgba8-sha256'
      || !Number.isSafeInteger(approved.width) || approved.width < 1
      || !Number.isSafeInteger(approved.height) || approved.height < 1
      || !/^[0-9a-f]{64}$/.test(approved.sha256)
      || JSON.stringify(approved.renderer) !== JSON.stringify(renderer)) {
    throw new Error('invalid or incompatible approved W1 pixel digest');
  }
  return approved;
}

export function checkWebApproval(run) {
  for (const path of [`${artifacts}.diff.txt`, `${artifacts}.png`, `${artifacts}.tmp.png`, `${visual}.received.json`]) rmSync(path, { force: true });
  try {
    const approved = approvedDigest();
    run(['open', url]);
    const snapshot = run(['snapshot', '-s', scope]);
    try {
      verifyApproval(null, name, snapshot, { kind: 'web-text' });
    } catch (error) {
      writeFileSync(`${artifacts}.diff.txt`, `${error.message}\n`);
      try {
        run(['screenshot', '--if-changed', scope, `${artifacts}.tmp.png`]);
        const digest = pixelDigest(`${artifacts}.tmp.png`);
        const textSha256 = createHash('sha256').update(readFileSync(`${artifacts}.txt`)).digest('hex');
        writeFileSync(`${visual}.received.json`, `${JSON.stringify({ ...digest, textSha256 }, null, 2)}\n`);
        if (digest.width !== approved.width || digest.height !== approved.height || digest.sha256 !== approved.sha256) {
          renameSync(`${artifacts}.tmp.png`, `${artifacts}.png`);
          console.log(`Visual change: ${artifacts}.png`);
        } else {
          console.log('Visual pixels unchanged');
        }
      } catch (captureError) {
        console.error(`Screenshot or pixel digest failed: ${captureError.message}`);
      } finally {
        rmSync(`${artifacts}.tmp.png`, { force: true });
      }
      throw error;
    }
  } finally {
    run(['close']);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const browser = '/ms-playwright/chromium-1208/chrome-linux64/chrome';
  const browserHash = createHash('sha256').update(readFileSync(browser)).digest('hex');
  const fontsHash = execFileSync('sh', ['-c', 'fc-list -f "%{file}\\n" | sort -u | xargs sha256sum | sha256sum'], { encoding: 'utf8' }).split(' ')[0];
  if (browserHash !== renderer.browserSha256 || fontsHash !== renderer.fontsSha256) {
    throw new Error('W1 renderer or font fingerprint mismatch; use the pinned renderer image');
  }
  process.env.AGENT_BROWSER_EXECUTABLE_PATH = browser;
  const session = process.env.WEB_APPROVAL_SESSION || `web-approval-${randomUUID()}`;
  const run = (args) => execFileSync('agent-browser', [
    '--session', session, '--allowed-domains', 'github.com', ...args,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  checkWebApproval(run);
}
