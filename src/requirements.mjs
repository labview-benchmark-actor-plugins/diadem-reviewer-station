import { createHash, randomBytes } from 'node:crypto';
import { open, lstat, mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { readBounded } from './bounded-read.mjs';
import { checkStationRoot, isWithin, realpathOfExisting, sameFile } from './convert.mjs';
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

function isExactIntegerToken(token, value) {
  const [, sign, integer, fraction = '', exponent = '0'] =
    /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  const digits = (integer + fraction).replace(/^0+/, '');
  if (digits === '') return value === 0;
  if (value === 0) return false;
  let end = digits.length;
  while (digits[end - 1] === '0') end -= 1;
  const significant = digits.slice(0, end);
  const expected = BigInt(value).toString();
  const expectedDigits = expected.startsWith('-') ? expected.slice(1) : expected;
  const expectedSignificant = expectedDigits.replace(/0+$/, '');
  return (sign === '-') === (value < 0)
    && significant === expectedSignificant
    && digits.length - significant.length + Number(exponent) - fraction.length
      === expectedDigits.length - expectedSignificant.length;
}

function checkSnapshotValues(snapshot, inexactNumbers) {
  const pending = [{ value: snapshot, path: '$' }];
  while (pending.length > 0) {
    const { value, path, holder, key } = pending.pop();
    const token = holder && inexactNumbers.get(holder)?.get(key);
    if (token !== undefined) refuse('invalid-snapshot', `${path}: ${token} is not exactly representable`);
    if (typeof value === 'string') {
      if (!value.isWellFormed()) refuse('invalid-snapshot', `${path}: not well-formed Unicode`);
    } else if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const [key, child] = entries[i];
        const childPath = Array.isArray(value) ? `${path}[${key}]`
          : /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
        pending.push({ value: child, path: childPath, holder: value, key });
      }
    }
  }
}

export async function convertRequirements({
  snapshotPath,
  stationRoot,
  readFs,
  writeFs = { open, mkdir, rename, rm },
  stagingName,
}) {
  await checkStationRoot(stationRoot);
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
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    snapshot = JSON.parse(text);
  } catch {
    refuse('bad-json', 'snapshot is not valid JSON');
  }
  if (snapshot?.schema !== 'ecosystem-requirements@1') {
    refuse('unknown-schema', '$.schema: expected ecosystem-requirements@1');
  }
  const schemaError = validateRequirementsSnapshot(snapshot);
  if (schemaError !== null) refuse('invalid-snapshot', schemaError);
  // Revivers recurse, so only use one after validation has bounded the snapshot's shape.
  const inexactNumbers = new WeakMap();
  snapshot = JSON.parse(text, function (key, value, context) {
    if (typeof value === 'number' && Number.isInteger(value) && !isExactIntegerToken(context.source, value)) {
      if (!inexactNumbers.has(this)) inexactNumbers.set(this, new Map());
      inexactNumbers.get(this).set(key, context.source);
    }
    return value;
  });
  checkSnapshotValues(snapshot, inexactNumbers);

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const directory = join(stationRoot, `requirements-${compactUtc(snapshot.builtAt)}-${sha256.slice(0, 8)}`);
  const tdmsPath = join(directory, 'requirements.tdms');
  const output = requirementsTdms(snapshot, sha256);
  if (stagingName !== undefined && (basename(stagingName) !== stagingName || stagingName === 'requirements.tdms')) {
    throw new RangeError('stagingName must be a plain file name other than requirements.tdms');
  }
  const staging = join(directory, stagingName ?? `.requirements.tdms.${randomBytes(8).toString('hex')}.staging`);
  const canonicalRoot = await realpathOfExisting(resolve(stationRoot));
  const checkContainment = async () => {
    // The output folder and files by the rule of the root, so a NITraces link in the root that leads to the output
    // folder, or to a file in it, is refused before anything is created there, and again on every recheck (DRS-REQ-014).
    await checkStationRoot(stationRoot, undefined, [directory, tdmsPath, staging]);
    const root = await realpathOfExisting(resolve(stationRoot));
    const target = await realpathOfExisting(resolve(directory));
    if (root !== canonicalRoot || !isWithin(target, canonicalRoot)) {
      refuse('output-outside-root', `requirements output directory is outside the canonical station root: ${directory}`);
    }
  };
  const checkSnapshotIsNotOutput = async () => {
    const outputIdentity = await lstat(tdmsPath, { bigint: true }).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (outputIdentity === null) return;
    const [snapshotRealpath, outputRealpath, snapshotIdentity] = await Promise.all([
      realpathOfExisting(resolve(snapshotPath)),
      realpathOfExisting(resolve(tdmsPath)),
      stat(snapshotPath, { bigint: true }),
    ]);
    if (snapshotRealpath === outputRealpath || sameFile(snapshotIdentity, outputIdentity)) {
      refuse('snapshot-is-output', `requirements output would overwrite the input snapshot: ${snapshotPath}`);
    }
  };
  await checkContainment();
  await checkSnapshotIsNotOutput();
  await writeFs.mkdir(directory, { recursive: true });
  await checkContainment();
  const directoryIdentity = await lstat(directory, { bigint: true });
  if (!directoryIdentity.isDirectory() || directoryIdentity.ino === 0n) {
    refuse('output-directory-changed', `cannot establish requirements output directory identity: ${directory}`);
  }
  let identity = null;
  const recheck = async () => {
    await checkContainment();
    if (!sameFile(directoryIdentity, await lstat(directory, { bigint: true }).catch(() => null))) {
      refuse('output-directory-changed', `requirements output directory changed: ${directory}`);
    }
  };
  try {
    await recheck();
    const handle = await writeFs.open(staging, 'wx');
    try {
      identity = await handle.stat({ bigint: true });
      await handle.writeFile(output);
    } finally {
      await handle.close();
    }
    // A swap between this check and the rename remains the known race tracked in #22.
    await recheck();
    await checkSnapshotIsNotOutput();
    if (!sameFile(identity, await lstat(staging, { bigint: true }).catch(() => null))) {
      refuse('staging-file-changed', `requirements staging file changed: ${staging}`);
    }
    await writeFs.rename(staging, tdmsPath);
  } catch (error) {
    if (identity !== null && await recheck().then(() => true, () => false)
      && sameFile(identity, await lstat(staging, { bigint: true }).catch(() => null))) {
      await writeFs.rm(staging, { force: true }).catch(() => {});
    }
    throw error;
  }
  return { tdmsPath, bytes: output.length, groups: snapshot.members.length };
}
