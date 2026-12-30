import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  CAPTURE_MARKERS,
  ConvertRefusal,
  convertRun,
  OPERATOR_TRIGGER_KIND,
  OPERATOR_TRIGGERS_FILE,
  parseOperatorTriggersText,
  runSourceDigest,
} from '../src/convert.mjs';
import { readTdms } from '../src/tdms-reader.mjs';

async function makeMinimalRun(root, { markers = [], sidecarLines = null } = {}) {
  const synthFolder = ['run', '1'.repeat(8), '2'.repeat(4), '4' + '3'.repeat(3), '8' + '4'.repeat(3), '5'.repeat(12)].join('-');
  const runDir = join(root, 'captures', synthFolder);
  const stationRoot = join(root, 'station-out');
  await mkdir(runDir, { recursive: true });
  await mkdir(stationRoot, { recursive: true });

  const startMs = 1798636080000;
  await writeFile(join(runDir, 'frame-00001.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await writeFile(
    join(runDir, 'resources.jsonl'),
    [
      JSON.stringify({ ms: startMs, cpuPct: 12.5, ramMb: 4096, diskPct: 3.0, disks: [] }),
      JSON.stringify({ ms: startMs + 1000, cpuPct: 45.0, ramMb: 4120, diskPct: 8.0, disks: [] }),
    ].join('\n') + '\n',
  );
  await writeFile(
    join(runDir, 'capture.json'),
    JSON.stringify({
      schema: 'labview-benchmark-actor/launch-capture@1',
      workload: 'desktop-capture',
      plane: 'WIN',
      source: 'ffmpeg-ddagrab',
      fps: 1,
      startMs,
      frameCount: 2,
      durationMs: 1000,
      screen: null,
      frames: [
        { index: 0, tMs: 0, timingTicks64: 0, cpuPct: 12.5, ramMb: 4096, diskPct: 3.0, image: 'frame-00001.png', imageBytes: 8, dhashHex: null },
        { index: 1, tMs: 1000, timingTicks64: 10000000, cpuPct: 45.0, ramMb: 4120, diskPct: 8.0, image: 'frame-00001.png', imageBytes: 8, dhashHex: null },
      ],
      resources: [],
      dualPacket: { shortPackets: 2, longPackets: 2, deferredFrames: 0 },
      markers,
      meta: {
        workload: 'desktop-capture',
        plane: 'WIN',
        source: 'ffmpeg-ddagrab',
        frameClock: 'arrival',
        utcOffsetMinutes: 60,
        stopUtcOffsetMinutes: 60,
      },
    }, null, 2) + '\n',
  );
  if (sidecarLines !== null) {
    await writeFile(join(runDir, OPERATOR_TRIGGERS_FILE), sidecarLines);
  }
  return { runDir, stationRoot, startMs };
}

function channelMap(tdms, groupName) {
  const groups = tdms.groups;
  const g = Array.isArray(groups)
    ? groups.find((item) => item.name === groupName)
    : groups instanceof Map
      ? groups.get(groupName)
      : groups?.[groupName];
  assert.ok(g, `Expected TDMS group ${groupName}`);
  const chs = g.channels;
  if (Array.isArray(chs)) {
    return Object.fromEntries(chs.map((c) => [c.name, Array.from(c.values)]));
  }
  if (chs instanceof Map) {
    return Object.fromEntries([...chs.entries()].map(([k, c]) => [k, Array.from(c.values ?? c.data)]));
  }
  return Object.fromEntries(Object.entries(chs).map(([k, c]) => [k, Array.from(c.values ?? c.data)]));
}

describe('ADR-0025 DRS operator-trigger conversion, digest & cursor helpers', () => {
  it('lists operator-triggers.jsonl in CAPTURE_MARKERS, skips crash-truncated final line, and refuses non-BMP or malformed records', () => {
    assert.ok(CAPTURE_MARKERS.includes('operator-triggers.jsonl'));
    const valid = {
      schema: 'mprr/operator-trigger@1',
      id: 'op-start-1',
      milestoneId: 5,
      milestoneName: 'OPERATOR-START',
      kind: 'operator-trigger',
      sourceKind: 'wei-ui-start',
      testId: 'TE-001',
      epochMs: 1798636080500,
      timingTicks64: null,
      emittedAtUtc: '2026-12-30T13:08:00.500Z',
      label: 'Start TE-001',
    };
    const parsed = parseOperatorTriggersText(`${JSON.stringify(valid)}\n{"partial":`, 'operator-triggers.jsonl');
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].id, 'op-start-1');

    assert.throws(
      () => parseOperatorTriggersText(`${JSON.stringify({ ...valid, label: 'Start 🧪' })}\n`, 'operator-triggers.jsonl'),
      (err) => err instanceof ConvertRefusal && err.code === 'label-unreadable',
    );
    assert.throws(
      () => parseOperatorTriggersText(`${JSON.stringify({ ...valid, schema: 'wrong@1' })}\n`, 'operator-triggers.jsonl'),
      (err) => err instanceof ConvertRefusal && err.code === 'unknown-schema',
    );
  });

  it('hashes operator-triggers.jsonl into source_digest when present and deduplicates against promoted capture.json markers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'drs-optrig-'));
    try {
      const startMs = 1798636080000;
      const promoted = {
        id: 'op-start-TE-001',
        kind: OPERATOR_TRIGGER_KIND,
        label: 'Operator Start (TE-001)',
        instantMs: 425,
        frameIndex: 0,
        createdAt: '2026-12-30T13:08:00.425Z',
        imageGrab: { toleranceMs: 200, nearestFrameIndex: 0, nearestCaptureEpochMs: 0, deltaMs: -425, admitted: false, imageRef: 'frame-00001.png' },
        source: { kind: 'wei-ui-start', sampleMs: startMs + 425, milestoneId: 5, testId: 'TE-001' },
      };
      const { runDir, stationRoot } = await makeMinimalRun(root, { markers: [promoted] });
      const digestWithoutSidecar = await runSourceDigest(runDir);
      assert.match(digestWithoutSidecar, /^[0-9a-f]{64}$/);

      const sidecar = [
        JSON.stringify({
          schema: 'mprr/operator-trigger@1',
          id: 'op-start-TE-001',
          milestoneId: 5,
          milestoneName: 'OPERATOR-START',
          kind: 'operator-trigger',
          sourceKind: 'wei-ui-start',
          testId: 'TE-001',
          epochMs: startMs + 425,
          timingTicks64: null,
          emittedAtUtc: '2026-12-30T13:08:00.425Z',
          label: 'Operator Start (TE-001)',
        }),
        JSON.stringify({
          schema: 'mprr/operator-trigger@1',
          id: 'op-stop-TE-001',
          milestoneId: 6,
          milestoneName: 'OPERATOR-STOP',
          kind: 'operator-trigger',
          sourceKind: 'wei-ui-stop',
          testId: 'TE-001',
          epochMs: startMs + 950,
          timingTicks64: null,
          emittedAtUtc: '2026-12-30T13:08:00.950Z',
          label: 'Operator Stop (TE-001)',
        }),
      ].join('\n') + '\n';
      await writeFile(join(runDir, OPERATOR_TRIGGERS_FILE), sidecar);
      const digestWithSidecar = await runSourceDigest(runDir);
      assert.match(digestWithSidecar, /^[0-9a-f]{64}$/);
      assert.notEqual(digestWithSidecar, digestWithoutSidecar);

      const res = await convertRun({ runDir, stationRoot });
      const tdms = readTdms(await readFile(res.tdmsPath));
      const m = channelMap(tdms, 'Markers');
      assert.deepEqual(m.Id, ['op-start-TE-001', 'op-stop-TE-001']);
      assert.deepEqual(m.Kind, ['operator-trigger', 'operator-trigger']);
      assert.deepEqual(m.SourceKind, ['wei-ui-start', 'wei-ui-stop']);
      assert.equal(m.FrameIndex[0], 0);
      assert.ok(Math.abs(m.Time_s[0] - 0.425) < 1e-6);
      assert.ok(Math.abs(m.Time_s[1] - 0.950) < 1e-6);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
