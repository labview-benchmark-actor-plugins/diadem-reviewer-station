import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { validResult } from '../src/agent-contract.mjs';
import { agentFixture, request } from './helpers/agent-fixture.mjs';
import { verifyApproval } from './helpers/approvals.mjs';
import { workDir } from './helpers/work-dir.mjs';

test('A7: the redacted stub command transcript on the existing synthetic fixture', async (t) => {
  const work = workDir('agent-approval');
  try {
    const { agent, args } = await agentFixture(work.dir);
    const transcript = [];
    const run = async (command, arguments_ = {}, expectedExit = 0) => {
      const result = await agent.execute(request(command, arguments_));
      assert.equal(result.exitCode, expectedExit, JSON.stringify(result));
      assert.ok(validResult(result));
      const argumentsOut = agent.store.protect(arguments_);
      if (command === 'open') {
        // Only these known path fields and generated report paths are volatile.
        argumentsOut.runDir = '<work>/captures/run-<uuid>';
        argumentsOut.stationRoot = '<station>';
      }
      if (command.startsWith('report.') && result.exitCode === 0) {
        // Stub reports take diadem/report.vbs's deterministic names, so the hash names exactly one written file.
        const reports = join(agent.store.stationRunDir, 'reports');
        const names = (await readdir(reports)).filter((name) => agent.store.hash(join(reports, name)) === result.data.path);
        assert.equal(names.length, 1);
        result.data.path = `<station>/run-<uuid>/reports/${names[0]}`;
      }
      transcript.push({ command, arguments: argumentsOut, result });
      return result.data;
    };
    await run('open', { ...args, instantS: 0.1 });
    await run('cursor.set', { instantS: 0.2 });
    await run('cursor.step', { by: 'frame', direction: 'previous' });
    await run('cursor.step', { by: 'marker', direction: 'next' });
    await run('cursor.step', { by: 'dett', direction: 'next', vi: 'Invented VI 1.vi' });
    await run('cursor.step', { by: 'dett', direction: 'previous', eventType: 26 });
    await run('cursor.step', { by: 'visa', direction: 'next', minimumDurationS: 0.0015 });
    await run('cursor.step', { by: 'gap', direction: 'previous' });
    await run('state');
    const added = await run('marker.add', { label: 'invented approved station label' });
    await run('marker.remove', { id: added.marker.id });
    await run('report.cursor');
    await run('report.clip', { fromMarkerId: 'fixture-start', toMarkerId: 'fixture-end' });
    await run('state', { 'invented invalid name': true }, 2);
    verifyApproval(t, 'agent-stub-transcript', transcript);
  } finally {
    work.remove();
  }
});
