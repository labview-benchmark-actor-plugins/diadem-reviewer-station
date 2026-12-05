import { createHash, randomBytes } from 'node:crypto';
import { open, mkdir, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { TextDecoder } from 'node:util';
import { readBounded } from './bounded-read.mjs';
import { ConvertRefusal, refuse } from './refusal.mjs';
import { encodeTdms } from './tdms-writer.mjs';
import { validateRequirementsSnapshot } from './requirements-schema.mjs';

export const REQUIREMENTS_SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;

function compactUtc(iso) {
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

function groupFor(member) {
  const hasName = (element) => element.name ?? '';
  const labelFor = (level) => level === 'L4' ? 'audited' : 'heuristic';
  return {
    name: member.repository,
    properties: {
      repository: member.repository,
      visibility: member.visibility,
      commit: member.commit ?? '',
      state: member.state,
      state_reason: member.stateReason ?? '',
      ci_state: member.ci.state,
      ci_check_runs: member.ci.checkRuns,
      level: member.level,
      label: member.label,
      level_reason: member.levelReason ?? '',
      count_L0: member.distribution.L0,
      count_L1: member.distribution.L1,
      count_L2: member.distribution.L2,
      count_L3: member.distribution.L3,
      count_L4: member.distribution.L4,
      alw_conclusion: member.alw.conclusion,
    },
    channels: [
      { name: 'ReqID', type: 'string', values: member.rows.map((row) => row.id) },
      { name: 'Status', type: 'string', values: member.rows.map((row) => row.status) },
      { name: 'Normalized', type: 'string', values: member.rows.map((row) => row.normalized) },
      { name: 'TestIDs', type: 'string', values: member.rows.map((row) => row.testIds.join(';')) },
      { name: 'ApiID', type: 'string', values: member.api.map((element) => element.id) },
      { name: 'Kind', type: 'string', values: member.api.map((element) => element.kind) },
      { name: 'Name', type: 'string', values: member.api.map(hasName) },
      { name: 'Level', type: 'string', values: member.api.map((element) => element.level) },
      { name: 'Label', type: 'string', values: member.api.map((element) => labelFor(element.level)) },
    ],
  };
}

function requirementsTdms(snapshot, sha256) {
  return encodeTdms({
    properties: {
      schema: snapshot.schema,
      scope: snapshot.scope,
      built_at: snapshot.builtAt,
      builder_repository: snapshot.builder.repository,
      builder_commit: snapshot.builder.commit,
      snapshot_sha256: sha256,
    },
    groups: snapshot.members.map(groupFor),
  });
}

export async function convertRequirements({
  snapshotPath,
  stationRoot,
  readFs,
  writeFs = { open, mkdir, rename, rm },
  stagingName,
}) {
  let bytes;
  try {
    bytes = await readBounded(snapshotPath, REQUIREMENTS_SNAPSHOT_MAX_BYTES, {
      fs: readFs,
      tooLarge: (detail) => new ConvertRefusal('snapshot-too-large', `snapshot exceeds the ${REQUIREMENTS_SNAPSHOT_MAX_BYTES}-byte limit (${detail})`),
    });
  } catch (error) {
    if (error instanceof ConvertRefusal) throw error;
    if (error.code === 'ENOENT') refuse('snapshot-missing', `${snapshotPath}: no such file`);
    throw new ConvertRefusal('snapshot-read', `cannot read snapshot: ${error.message}`);
  }
  let snapshot;
  try {
    snapshot = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    refuse('bad-json', 'snapshot is not valid JSON');
  }
  if (snapshot?.schema !== 'ecosystem-requirements@1') {
    refuse('unknown-schema', '$.schema: expected ecosystem-requirements@1');
  }
  const schemaError = validateRequirementsSnapshot(snapshot);
  if (schemaError !== null) refuse('invalid-snapshot', schemaError);

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const directory = join(stationRoot, `requirements-${compactUtc(snapshot.builtAt)}-${sha256.slice(0, 8)}`);
  const tdmsPath = join(directory, 'requirements.tdms');
  const output = requirementsTdms(snapshot, sha256);
  if (stagingName !== undefined && (basename(stagingName) !== stagingName || stagingName === 'requirements.tdms')) {
    throw new RangeError('stagingName must be a plain file name other than requirements.tdms');
  }
  await writeFs.mkdir(directory, { recursive: true });
  const staging = join(directory, stagingName ?? `.requirements.tdms.${randomBytes(8).toString('hex')}.staging`);
  let created = false;
  try {
    const handle = await writeFs.open(staging, 'wx');
    created = true;
    try {
      await handle.writeFile(output);
    } finally {
      await handle.close();
    }
    await writeFs.rename(staging, tdmsPath);
  } catch (error) {
    if (created) await writeFs.rm(staging, { force: true }).catch(() => {});
    throw error;
  }
  return { tdmsPath, bytes: output.length, groups: snapshot.members.length };
}
