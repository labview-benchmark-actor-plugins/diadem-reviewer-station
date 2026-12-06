import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import manifest from '../diadem-support.json' with { type: 'json' };
import { detectDIAdem, validateDIAdemSupport } from '../src/diadem-support.mjs';

const registration = { productVersion: '26.8.0f10135', bitness: 64, executable: 'C:\\NI\\DIAdem.exe' };
const execute = promisify(execFile);

test('T-019: the bundled probe runs in a child of a Restricted session without requiring DIAdem', {
  skip: process.platform !== 'win32',
}, async () => {
  const env = { ...process.env, PSExecutionPolicyPreference: 'Restricted' };
  const moduleUrl = new URL('../src/diadem-support.mjs', import.meta.url).href;
  const code = `const { detectDIAdem } = await import(${JSON.stringify(moduleUrl)}); `
    + 'const result = await detectDIAdem(); if (typeof result.available !== "boolean") throw new Error("Invalid detection result");';
  await execute(process.execPath, ['--input-type=module', '--eval', code], {
    env, windowsHide: true, timeout: 20_000,
  });
});

test('T-019: a verified 64-bit product version is admitted using registration metadata only', async () => {
  let reads = 0;
  const result = await detectDIAdem({
    platform: 'win32', readRegistration: async () => { reads += 1; return registration; },
  });
  assert.deepEqual(result, { available: true, ...registration });
  assert.equal(reads, 1);
});

test('T-019: absent, unlisted and 32-bit registrations are refused with a fix hint', async () => {
  for (const value of [null, { ...registration, productVersion: '26.3.0' }, { ...registration, bitness: 32 }]) {
    const result = await detectDIAdem({ platform: 'win32', readRegistration: async () => value });
    assert.equal(result.available, false);
    assert.match(result.cause, /Install|repair/);
    assert.doesNotMatch(result.cause, /[\r\n]/);
  }
  await assert.rejects(detectDIAdem({
    platform: 'win32', readRegistration: async () => ({ ...registration, executable: 'relative.exe' }),
  }), /Invalid DIAdem registration metadata.*Repair/);
});

test('T-019: another platform never probes Windows and metadata failures are not hidden', async () => {
  const failure = new Error('registration unreadable');
  let reads = 0;
  const readRegistration = async () => { reads += 1; throw failure; };
  assert.equal((await detectDIAdem({ platform: 'linux', readRegistration })).available, false);
  assert.equal(reads, 0);
  await assert.rejects(detectDIAdem({ platform: 'win32', readRegistration }), (error) => error === failure);
});

test('T-019: invalid release metadata is refused before a registration read', async () => {
  validateDIAdemSupport(manifest);
  const release = manifest.releases[0];
  for (const support of [
    null, { ...manifest, releases: [] }, { ...manifest, unknown: true },
    { ...manifest, releases: [{ ...release, bitness: 32 }] },
    { ...manifest, releases: [{ ...release, productVersion: '26.8.0f10135\n' }] },
    { ...manifest, releases: [release, { ...release, product: 'DIAdem 2026 Q2' }] },
  ]) {
    let reads = 0;
    await assert.rejects(detectDIAdem({
      platform: 'win32', support, readRegistration: async () => { reads += 1; return registration; },
    }), /Invalid DRS support manifest.*Reinstall/);
    assert.equal(reads, 0);
  }
});
