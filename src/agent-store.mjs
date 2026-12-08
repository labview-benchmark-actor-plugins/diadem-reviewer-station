import { createHmac, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, rm, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { readBounded } from './bounded-read.mjs';
import {
  acquireLock, checkStationRoot, isWithin, realpathOfExisting, releaseLock, RUN_DIRECTORY, sameFile,
  STATION_MARKERS_LOCK_TIMEOUT_MS,
} from './convert.mjs';
import { AgentError } from './agent-contract.mjs';

// A path lookup that finds nothing there: ENOENT, or ENOTDIR for a missing folder.
const pathGone = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

// A report refusal with its code, keeping the original error as its message and cause.
function reportError(code, error) {
  if (error instanceof AgentError && error.code === code) return error;
  const refusal = new AgentError(code, String(error?.message ?? code));
  refusal.cause = error;
  return refusal;
}

export const SALT_FILE = '.drs-agent-salt';
export const REVEAL_FILE = 'reveal.json';
export const LOG_FILE = 'commands.jsonl';

const PUBLIC_KEYS = new Set(('runDir stationRoot instantS markerId fromMarkerId toMarkerId by direction eventType vi minimumDurationS label id '
  + 'state ShownRow frame curves E1 marker markers row frameIndex image ageMs intervalS arrivalTimed group channel unit value '
  + 'sampleInstantS availability fromS untilS dettCount visaCount markerCount dett visa durationS call type statusCode '
  + 'event details kind selection path pageCount rendered acceptance schema evidence pages firstWrittenRow lastWrittenRow '
  + 'removed code detail outcomeUnknown elapsedMs').split(' '));
const PUBLIC_STRINGS = {
  by: ['frame', 'marker', 'dett', 'visa', 'gap'],
  direction: ['previous', 'next', 'first', 'last'],
  group: ['Resources', 'Gpu'],
  unit: ['', 's', 'ms', '%', 'MB', 'MiB', 'MB/s', 'W', '°C'],
  availability: ['sampled', 'not-sampled'],
  kind: ['cursor', 'clip', 'user-marker', 'agent-cue', 'dett-user-event', 'station-marker'],
  evidence: ['stub', 'diadem'],
  schema: ['diadem-reviewer-station/stub-report@1', 'diadem-reviewer-station/stub-report@2'],
};
const PUBLIC_CHANNEL = /^(?:CpuPct|RamMb|DiskPct|Disk\d+(?:Write|Read)MBs|Gpu\d+(?:UtilizationPct|MemoryUsedMb|MemoryTotalMb|PowerW|TemperatureC))$/;

class SaltReady {
  constructor(salt) {
    this.salt = salt;
  }
}

export class AgentStore {
  constructor({ runDir, stationRoot }) {
    this.runDir = resolve(runDir);
    this.stationRoot = resolve(stationRoot);
    this.stationRunDir = join(this.stationRoot, basename(this.runDir));
    this.reveal = false;
    this.issuedHashes = new Set();
  }

  async initialize() {
    await checkStationRoot(this.stationRoot, this.runDir);
    if (!RUN_DIRECTORY.test(basename(this.runDir)) || !(await stat(this.runDir)).isDirectory()) {
      throw new AgentError('bad-run-folder');
    }
    await checkStationRoot(this.stationRoot, this.runDir);
    this.rootReal = await realpathOfExisting(this.stationRoot);
    await this.directory(this.stationRoot);
    const path = join(this.stationRoot, SALT_FILE);
    const lockPath = `${path}.lock`;
    // A complete salt is never rewritten, so it is read without the lock: before each attempt, a waiter that finds
    // all 32 bytes stops waiting. Only creation, and a salt still incomplete, are read under the lock (DRS#70).
    const recheck = async () => {
      await this.guard(path);
      await this.guard(lockPath);
      const salt = await readBounded(path, 32, { tooLarge: () => new AgentError('salt-invalid') }).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (salt?.length === 32) throw new SaltReady(salt);
    };
    let lock;
    try {
      lock = await acquireLock(lockPath, STATION_MARKERS_LOCK_TIMEOUT_MS, recheck, open);
    } catch (error) {
      if (!(error instanceof SaltReady)) throw error;
      this.salt = error.salt;
      await this.directory(join(this.stationRunDir, 'agent'));
      return this;
    }
    try {
      await this.guard(path);
      let handle;
      try {
        handle = await open(path, 'wx', 0o600);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      if (handle) {
        try {
          await this.checkHandle(path, handle);
          await handle.writeFile(randomBytes(32));
        } finally {
          await handle.close();
        }
      }
      await this.guard(path);
      const salt = await readBounded(path, 32, { tooLarge: () => new AgentError('salt-invalid') });
      if (salt.length !== 32) throw new AgentError('salt-invalid');
      this.salt = salt;
    } finally {
      await releaseLock(lock);
    }
    await this.directory(join(this.stationRunDir, 'agent'));
    return this;
  }

  async guard(path) {
    await checkStationRoot(this.stationRoot, this.runDir);
    if (!isWithin(resolve(path), this.stationRoot)
        || !isWithin(await realpathOfExisting(path), this.rootReal)) throw new AgentError('unsafe-path');
    await checkStationRoot(path, this.runDir);
    try {
      const info = await lstat(path);
      if ((!info.isFile() && !info.isDirectory()) || (info.isFile() && info.nlink !== 1)) {
        throw new AgentError('unsafe-path');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async directory(path) {
    await this.guard(path);
    await mkdir(path, { recursive: true, mode: 0o700 });
    await this.guard(path);
    if (!(await stat(path)).isDirectory()) throw new AgentError('unsafe-path');
  }

  // The path must still name the handle's file: a file or folder replaced, or renamed or removed without a replacement
  // (ENOENT, ENOTDIR), is unsafe-path alike; so is a folder on the path replaced by a file, which guard meets as ENOTDIR.
  async checkHandle(path, handle) {
    try {
      await this.guard(path);
    } catch (error) {
      if (pathGone(error)) throw new AgentError('unsafe-path');
      throw error;
    }
    const info = await handle.stat({ bigint: true });
    let named;
    try {
      named = await lstat(path, { bigint: true });
    } catch (error) {
      if (pathGone(error)) throw new AgentError('unsafe-path');
      throw error;
    }
    if (!info.isFile() || info.nlink !== 1n || !sameFile(info, named)) throw new AgentError('unsafe-path');
  }

  async readReveal() {
    this.reveal = false;
    const path = join(this.stationRunDir, 'agent', REVEAL_FILE);
    await this.guard(path);
    let bytes;
    try {
      bytes = await readBounded(path, 4096, { tooLarge: () => new AgentError('reveal-invalid') });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    let flag;
    try {
      flag = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new AgentError('reveal-invalid');
    }
    if (!flag || Object.keys(flag).length !== 1 || typeof flag.revealNames !== 'boolean') throw new AgentError('reveal-invalid');
    this.reveal = flag.revealNames;
  }

  hash(value) {
    const hashed = `h:${createHmac('sha256', this.salt).update(value, 'utf8').digest('hex').slice(0, 12)}`;
    this.issuedHashes.add(hashed);
    return hashed;
  }

  matches(value, selector) {
    return value === selector || this.hash(value) === selector;
  }

  protect(value, key = '', reveal = this.reveal) {
    if (typeof value === 'string') {
      if (['id', 'markerId', 'fromMarkerId', 'toMarkerId', 'vi'].includes(key) && this.issuedHashes.has(value)) return value;
      if (reveal || value === '' || PUBLIC_STRINGS[key]?.includes(value)
          || (key === 'channel' && PUBLIC_CHANNEL.test(value))) return value;
      return this.hash(value);
    }
    if (Array.isArray(value)) return value.map((item) => this.protect(item, key, reveal));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [
        reveal || PUBLIC_KEYS.has(name) ? name : this.hash(name), this.protect(item, name, reveal),
      ]));
    }
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  }

  async startLog() {
    const path = join(this.stationRunDir, 'agent', LOG_FILE);
    await this.guard(path);
    const handle = await open(path, 'a', 0o600);
    try {
      await this.checkHandle(path, handle);
    } catch (error) {
      await handle.close();
      throw error;
    }
    return { path, handle };
  }

  async appendLog(log, entry) {
    await this.checkHandle(log.path, log.handle);
    await log.handle.writeFile(`${JSON.stringify(entry)}\n`, 'utf8');
  }

  // Stub evidence under the names diadem/report.vbs gives its PDFs (DrsReportFreeName): stub-<base>.json, else
  // stub-<base>-2.json to stub-<base>-99.json, the first name no file or folder has; an existing file is never replaced.
  // Refusals use the REPORT codes: an unsafe or unavailable reports folder, or a report file that changed while it
  // was written, is report-target; a name taken meanwhile is report-exists; a failed write is report-failed. On a refusal
  // only the file at the report's path with the report's identity is removed: a report file or folder renamed away
  // meanwhile is left as it is, and nothing at the path is nothing to clean up, not a cleanup failure.
  async writeStubReport(kind, { base, markers, pages, ...metadata }) {
    const reveal = this.reveal;
    const reports = join(this.stationRunDir, 'reports');
    try {
      await this.directory(reports);
    } catch (error) {
      throw reportError('report-target', error);
    }
    const document = this.protect({
      schema: 'diadem-reviewer-station/stub-report@2', evidence: 'stub', rendered: false, acceptance: false,
      kind, ...metadata,
    }, '', reveal);
    let path;
    let handle;
    for (let n = 1; !handle; n += 1) {
      if (n > 99) throw new AgentError('report-exists');
      path = join(reports, `stub-${base}${n === 1 ? '' : `-${n}`}.json`);
      try {
        await lstat(path);
        continue;
      } catch (error) {
        if (error.code !== 'ENOENT') throw reportError('report-target', error);
      }
      try {
        await this.guard(path);
      } catch (error) {
        throw reportError('report-target', error);
      }
      try {
        handle = await open(path, 'wx', 0o600);
      } catch (error) {
        throw reportError(error.code === 'EEXIST' ? 'report-exists' : 'report-failed', error);
      }
    }
    const writeArray = async (items) => {
      let count = 0;
      for await (const item of items) {
        const json = JSON.stringify(this.protect(item, '', reveal));
        if (json === undefined) throw new AgentError('driver-failed');
        await handle.writeFile(`${count ? ',\n' : ''}${json}`, 'utf8');
        count += 1;
      }
      return count;
    };
    let identity = null;
    let pageCount;
    try {
      identity = await handle.stat({ bigint: true });
      await this.checkHandle(path, handle);
      await handle.writeFile(`${JSON.stringify(document).slice(0, -1)},\n"markers":[\n`, 'utf8');
      await writeArray(markers);
      await handle.writeFile('\n],\n"pages":[\n', 'utf8');
      pageCount = await writeArray(pages);
      await handle.writeFile('\n]\n}\n', 'utf8');
      await this.checkHandle(path, handle);
      await handle.close();
    } catch (error) {
      const failures = [error];
      try {
        await handle.close();
      } catch (closeError) {
        failures.push(closeError);
      }
      try {
        await this.guard(path);
        if (sameFile(identity, await lstat(path, { bigint: true }))) await rm(path);
      } catch (cleanupError) {
        if (!pathGone(cleanupError)) failures.push(cleanupError);
      }
      const code = !(error instanceof AgentError) ? 'report-failed' : error.code === 'unsafe-path' ? 'report-target' : error.code;
      if (failures.length > 1) {
        const failure = new AggregateError(failures, 'Stub report failed and cleanup also failed; inspect station reports before retrying.', { cause: error });
        failure.code = code;
        throw failure;
      }
      throw reportError(code, error);
    }
    return { path, kind, pageCount, rendered: false, acceptance: false };
  }
}
