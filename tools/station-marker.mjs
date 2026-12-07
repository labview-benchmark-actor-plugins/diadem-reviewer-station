// The station marker step of the DRS Review (P4, ADR-0008 decision 3): diadem/review.vbs runs it after closing the
// review, then opens the run again. It adds or removes one station marker in the station's sidecar and converts the
// run again, so run.tdms shows the change. The LBA run folder is only read (DRS-REQ-014).
//
//   node tools/station-marker.mjs add --instant-ns=<ns> --label-hex=<hex> --run-folder <dir> --station-root <dir> --result <file>
//   node tools/station-marker.mjs remove --id-hex=<hex> --run-folder <dir> --station-root <dir> --result <file>
//
// --instant-ns is the cursor in whole nanoseconds after the run's first frame. Text arrives as UTF-16 code units of
// four hex digits each, so neither quoting nor a code page applies on the command line. The result file is UTF-16
// text with a byte order mark: the status (ok, refused, in-use, not-converted or failed), the marker id and a
// message, one per line. Only ok exits 0. refused saved nothing; in-use and not-converted saved the change in the
// sidecar, but run.tdms was not replaced. A label must be plain text that DIAdem 2026 can read: one with a character
// outside the Basic Multilingual Plane, such as an emoji, is refused.

import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { validInstant } from '../src/agent-contract.mjs';
import { addStationMarker, ConvertRefusal, convertRun, removeStationMarker } from '../src/convert.mjs';

const OPTIONS = {
  'instant-ns': { type: 'string' },
  'label-hex': { type: 'string' },
  'id-hex': { type: 'string' },
  'run-folder': { type: 'string' },
  'station-root': { type: 'string' },
  result: { type: 'string' },
};
const REOPEN = 'Close DIAdem without saving and open the run again with tools\\open-review.ps1';

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const clause = (text) => oneLine(text).replace(/[\s.]+$/, '');

class Refusal extends Error {}

function decodeHex(value, name) {
  if (typeof value !== 'string' || !/^(?:[0-9A-Fa-f]{4})*$/.test(value)) {
    throw new Refusal(`--${name} must be UTF-16 code units of four hex digits each`);
  }
  return String.fromCharCode(...(value.match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)));
}

function request(args) {
  const { values, positionals } = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  const [action, ...rest] = positionals;
  if (!['add', 'remove'].includes(action) || rest.length) throw new Refusal('give the action add or remove');
  for (const name of ['run-folder', 'station-root', 'result']) {
    if (!values[name]) throw new Refusal(`give --${name}`);
  }
  const base = { action, runDir: values['run-folder'], stationRoot: values['station-root'] };
  if (action === 'remove') {
    const id = decodeHex(values['id-hex'], 'id-hex');
    if (id === '') throw new Refusal('give the id of the station marker to remove');
    return { ...base, id };
  }
  const ns = values['instant-ns'];
  if (typeof ns !== 'string' || !/^-?\d{1,15}$/.test(ns)) throw new Refusal('give --instant-ns as whole nanoseconds');
  const instantMs = Number(ns) / 1e6;
  if (!validInstant(instantMs / 1000)) throw new Refusal('a station marker must be within a day of the run\'s first frame');
  const label = decodeHex(values['label-hex'] ?? '', 'label-hex');
  if (/[\uD800-\uDFFF]/.test(label)) {
    throw new Refusal('the label must be plain text that DIAdem 2026 can read, without a character such as an emoji');
  }
  return { ...base, instantMs, label };
}

function refusalMessage(error) {
  if (error.code === 'station-marker-not-found') return 'That station marker is no longer in the station\'s markers; nothing was removed.';
  if (error.code === 'busy') return 'Another station step holds the station markers lock. Retry in a moment; nothing was saved.';
  return `The station marker was refused: ${clause(error.message)}. Nothing was saved.`;
}

async function edit(args) {
  let marker;
  let saved = false;
  try {
    const wanted = request(args);
    const { runDir, stationRoot } = wanted;
    if (wanted.action === 'add') {
      ({ marker } = await addStationMarker({ runDir, stationRoot, instantMs: wanted.instantMs, label: wanted.label, id: `s-${randomUUID()}` }));
    } else {
      ({ marker } = await removeStationMarker({ runDir, stationRoot, id: wanted.id }));
    }
    saved = true;
    await convertRun({ runDir, stationRoot });
    return ['ok', marker.id, ''];
  } catch (error) {
    if (!saved) {
      if (error instanceof Refusal) return ['refused', '', `The station marker was refused: ${clause(error.message)}. Nothing was saved.`];
      if (error instanceof ConvertRefusal) return ['refused', '', refusalMessage(error)];
      if (error?.code?.startsWith?.('ERR_PARSE_ARGS')) return ['refused', '', `The station marker step was given ${clause(error.message)}. Nothing was saved.`];
      return ['failed', '', `The station marker step failed: ${clause(error?.message)}. Nothing was saved.`];
    }
    if (error?.runFileInUse) {
      return ['in-use', marker.id, `The station marker change was saved, but DIAdem still holds this run's run.tdms, so the review does not show it yet. ${REOPEN}.`];
    }
    return ['not-converted', marker.id, `The station marker change was saved, but the run was not converted again: ${clause(error?.message)}. ${REOPEN}.`];
  }
}

const outside = (folder, path) => {
  const rel = relative(folder, path);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
};
const args = process.argv.slice(2);
const { values } = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: false });
const result = typeof values.result === 'string' && values.result !== '' ? resolve(values.result) : null;
const runFolder = typeof values['run-folder'] === 'string' && values['run-folder'] !== '' ? resolve(values['run-folder']) : null;
const inRun = result !== null && runFolder !== null && !outside(runFolder, result);
if (result === null || inRun) {
  process.stderr.write(`${result === null ? 'Give --result' : 'Give --result outside the LBA run folder'}; nothing was saved.\n`);
  process.exitCode = 2;
} else {
  const [status, id, message] = await edit(args);
  await writeFile(result, `\uFEFF${status}\r\n${oneLine(id)}\r\n${oneLine(message)}\r\n`, 'utf16le');
  process.exitCode = status === 'ok' ? 0 : 1;
}
