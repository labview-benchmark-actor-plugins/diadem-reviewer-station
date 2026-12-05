// Make a local T-015 input without reading a capture or starting DIAdem.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertRun, injectedDettSource } from '../src/convert.mjs';
import { writeSyntheticRun } from '../src/synthetic-run.mjs';

const parent = await mkdtemp(join(tmpdir(), 'drs-review-'));
const run = await writeSyntheticRun(parent, {
  dettText: { offsetMinutes: 0 },
  iotrace: { format: 'xml', offsetMinutes: 0 },
});
const { tdmsPath } = await convertRun({
  runDir: run.runDir,
  stationRoot: join(parent, 'station'),
  dett: injectedDettSource(run.dettTrace),
});
console.log(tdmsPath);
