import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readCalls, runEntry, skipWithoutPowerShell, supportedRegistration, writeStub } from './helpers/open-review.mjs';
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
      const shown = values('Frames', 'ShownRow');
      const rows = values('Frames', 'Time_s').map((s, i) => `${Math.round(s * 1e9)}\t${shown[i]}`);
      const output = execFileSync('cscript.exe', ['//nologo', script, '/stdin'], {
        input: rows.join('\r\n'), encoding: 'utf8',
      });
      assert.match(output, /all 5 operator positions match/);
      assert.match(output, /100,000-packet gap uses \d+ time reads and 1 indexed read/);
      assert.match(output, /the caption names each curve not sampled at 7 cursors, in E5's words/);
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('a refused or failed open leaves the Data Portal and VIEW as they were; a close removes only DRS\'s user commands', {
  skip: process.platform !== 'win32',
}, () => {
  const script = fileURLToPath(new URL('./review-open.wsf', import.meta.url));
  const output = execFileSync('cscript.exe', ['//nologo', script], { encoding: 'utf8' });
  assert.match(output, /a refused run never loads; a failed open leaves the portal and VIEW as they were/);
  assert.match(output, /a review closes removing only its own user commands by name, keeping later ones in order/);
});

test('the repository table command shows only the repository named when its menu opened', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('./requirements-selection.wsf', import.meta.url));
  const output = execFileSync('cscript.exe', ['//nologo', script], { encoding: 'utf8' });
  assert.match(output, /beta then alpha; isolated menu and matching requirements\/API details/);
});

// T-015's developer route: -Tdms opens an already converted run.tdms with the same exit codes and success line.
test('the -Tdms developer route refuses bad input and an open DIAdem, and opens with one line', {
  skip: process.platform !== 'win32' ? 'the -Tdms route takes only a local Windows path' : skipWithoutPowerShell,
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-tdms-route-'));
  try {
    const tdms = join(parent, 'run.tdms');
    await writeFile(tdms, 'host-free launch fixture');
    await writeFile(join(parent, 'capture.json'), '{}');
    for (const [name, args, config, code, line, calls] of [
      ['blank -Tdms', ['-Tdms', '  '], {}, 2, /^Supply -Tdms with a trusted local run\.tdms/, []],
      ['-UseOpenDIAdem alone', ['-UseOpenDIAdem'], {}, 2, /^Supply -Tdms with a trusted local run\.tdms/, []],
      ['not a run.tdms', ['-Tdms', join(parent, 'capture.json')], {}, 2, /^Select a trusted local station run\.tdms/, []],
      ['an unlisted release', ['-Tdms', tdms, '-UseOpenDIAdem'], { registration: { ...supportedRegistration, productVersion: '26.3.0' } }, 5, /^DIAdem 26\.3\.0 \(64-bit\) is not a supported release\./, []],
      ['DIAdem open without -UseOpenDIAdem', ['-Tdms', tdms], { instances: 'one' }, 7, /^DIAdem is already open\. No review command was sent\./, ['registered', 'instances']],
      ['an idle open DIAdem', ['-Tdms', tdms, '-UseOpenDIAdem'], { instances: 'one' }, 0, null, null],
    ]) {
      await t.test(name, async () => {
        const stub = join(parent, `stub-${name.replaceAll(/\W+/g, '-')}`);
        await writeStub(stub, config);
        const result = await runEntry(args, { stub });
        assert.equal(result.status, code, result.stderr);
        if (code === 0) {
          assert.match(result.stdout, /^DRS Review opened(\r?\n)?$/);
          assert.equal(result.stderr, '');
          const set = (await readCalls(stub)).find((call) => call.startsWith('set held DrsLaunchTdms='));
          assert.equal(await realpath(set.slice('set held DrsLaunchTdms='.length)), await realpath(tdms));
        } else {
          assert.equal(result.stdout, '');
          assert.match(result.stderr, /^[^\r\n]+(\r?\n)?$/);
          assert.match(result.stderr.trim(), line);
          assert.deepEqual(await readCalls(stub), calls);
        }
      });
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});