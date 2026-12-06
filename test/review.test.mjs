import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readTdms } from './helpers/tdms-read.mjs';

test('the host-free fixture has images and trace labels for the T-015 selection regressions', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-test-'));
  try {
    const cli = fileURLToPath(new URL('../tools/prepare-review.mjs', import.meta.url));
    const file = execFileSync(process.execPath, [cli], {
      encoding: 'utf8', env: { ...process.env, TMPDIR: parent, TEMP: parent, TMP: parent },
    }).trim();
    assert.equal(basename(file), 'run.tdms');
    const { properties, groups } = readTdms(await readFile(file));
    assert.equal(properties.drs_schema, 'diadem-reviewer-station/run@1');
    assert.deepEqual([...groups.keys()].sort(), ['DettEvents', 'Frames', 'Gpu', 'Markers', 'Resources', 'Uniform', 'VisaCalls']);
    const values = (group, col) => groups.get(group).channels.get(col).values;
    for (const [g, c] of [['DettEvents', 'VI'], ['VisaCalls', 'Call'], ['Markers', 'Label']]) {
      const labels = values(g, c);
      assert.ok(labels.length && labels.every(label => label.length > 0), `${g}/${c}`);
    }
    const written = values('Frames', 'Written');
    const images = values('Frames', 'Image');
    assert.equal(written.length, 24);
    for (const [i, name] of images.entries()) {
      if (i === 6) {
        assert.equal(written[i], 0);
        assert.equal(name, '');
      } else {
        assert.equal(written[i], 1);
        const png = await readFile(join(properties.lba_run_dir, name));
        assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      }
    }
    if (process.platform === 'win32') {
      const script = fileURLToPath(new URL('./review-cursor.wsf', import.meta.url));
      const rows = values('Frames', 'Time_s').map((s, i) => `${Math.round(s * 1e9)}\t${written[i]}`);
      const output = execFileSync('cscript.exe', ['//nologo', script, '/stdin'], {
        input: rows.join('\r\n'), encoding: 'utf8',
      });
      assert.match(output, /all 5 operator positions match/);
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('the launcher refuses missing or blank input before generation or DIAdem contact', { skip: process.platform !== 'win32' }, async (t) => {
  const launcher = fileURLToPath(new URL('../tools/open-review.ps1', import.meta.url)).replaceAll("'", "''");
  for (const args of ['', '-UseOpenDIAdem', "-Tdms '  '"]) {
    await t.test(args || 'no arguments', () => {
      const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `
        function New-Object { throw 'Unexpected object creation in input-refusal test.' }
        function node { throw 'Unexpected fixture generation in input-refusal test.' }
        & '${launcher}' ${args}
      `], { encoding: 'utf8', timeout: 15_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Supply -Tdms with a trusted local run\.tdms/);
      assert.doesNotMatch(result.stdout, /DRS Review opened/);
    });
  }
});

test('a refused or failed open leaves the Data Portal and VIEW as they were', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('./review-open.wsf', import.meta.url));
  const output = execFileSync('cscript.exe', ['//nologo', script], { encoding: 'utf8' });
  assert.match(output, /a refused run never loads; a failed open leaves the portal and VIEW as they were/);
});
