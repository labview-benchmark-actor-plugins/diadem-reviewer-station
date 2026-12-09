// Runs tools/open-review.ps1 as LBA does, with DIAdem replaced by test/helpers/diadem-stub.ps1 (DRS_DIADEM_STUB).
// Windows PowerShell on Windows, PowerShell 7 elsewhere; the stub never contacts DIAdem.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import support from '../../diadem-support.json' with { type: 'json' };

export const entry = fileURLToPath(new URL('../../tools/open-review.ps1', import.meta.url));
export const requirementsEntry = fileURLToPath(new URL('../../tools/open-requirements.ps1', import.meta.url));
export const checkTracesEntry = fileURLToPath(new URL('../../tools/check-traces.ps1', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const stubScript = fileURLToPath(new URL('./diadem-stub.ps1', import.meta.url));
const mutexScript = fileURLToPath(new URL('./review-mutex.ps1', import.meta.url));

/** Copies the station's runtime files to folder, less `missing` (a repository path); resolves the copy's entry. */
export async function stationWithout(folder, missing, entryName = 'open-review.ps1') {
  for (const name of ['diadem', 'src', 'tools', 'vendor', 'diadem-support.json', 'diadem-support.schema.json', 'package.json']) {
    await cp(join(repo, name), join(folder, name), { recursive: true });
  }
  await rm(join(folder, ...missing.split('/')));
  return join(folder, 'tools', entryName);
}

export const supportedRegistration = Object.freeze({
  productVersion: support.releases[0].productVersion, bitness: 64, executable: 'C:\\NI\\DIAdem\\DIAdem.exe',
});

/** The absolute path of the PowerShell that LBA would use here, or null when there is none. */
export function findPowerShell() {
  const command = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const probe = spawnSync(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '[Diagnostics.Process]::GetCurrentProcess().MainModule.FileName'], { encoding: 'utf8', timeout: 60_000 });
  return probe.error || probe.status !== 0 ? null : probe.stdout.trim();
}

export const powershell = findPowerShell();
export const skipWithoutPowerShell = powershell === null
  ? `${process.platform === 'win32' ? 'powershell.exe' : 'pwsh'} is not available to run tools/open-review.ps1`
  : false;

/** Writes a stub folder; registration null means none registered, undefined leaves registration.json out. */
export async function writeStub(folder, options = {}) {
  const { registration, ...config } = options;
  await mkdir(folder, { recursive: true });
  await copyFile(stubScript, join(folder, 'automation.ps1'));
  const stub = {
    mutexName: `Local\\DRS.ReviewLaunch.test-${randomUUID()}`,
    instances: 'none', registered: true, locked: false, scenario: 'opened', ...config,
  };
  await writeFile(join(folder, 'stub.json'), JSON.stringify(stub));
  const value = 'registration' in options ? registration : supportedRegistration;
  if (value !== undefined) await writeFile(join(folder, 'registration.json'), JSON.stringify(value));
  return stub;
}

export async function readCalls(folder) {
  const text = await readFile(join(folder, 'calls.log'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return text.split('\n').filter(Boolean);
}

function environment(stub, { node = true, emptyDir } = {}) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(path|psmodulepath|drs_diadem_stub)$/i.test(name)) env[name] = value;
  }
  const inherited = process.env.PATH ?? '';
  env[process.platform === 'win32' ? 'Path' : 'PATH'] = node ? [dirname(process.execPath), inherited].join(delimiter) : emptyDir;
  env.DRS_DIADEM_STUB = stub;
  return env;
}

/** Runs the entry (or the station copy's `script`) with LBA's command line; resolves { status, stdout, stderr }. */
export function runEntry(args, { stub, node = true, emptyDir, timeout = 120_000, script = entry, env = {} } = {}) {
  if (!stub) throw new Error('runEntry needs a stub folder; tests never reach DIAdem.');
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script, ...args,
    ], { env: { ...environment(stub, { node, emptyDir }), ...env }, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), timeout);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/**
 * Holds the stub's launch mutex from another process: 'held' owns it, 'abandoned' leaves it abandoned by a finished
 * thread, 'anchor' only keeps it in existence. Resolves a function that ends the holder.
 */
export async function holdMutex(name, mode) {
  const child = spawn(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', mutexScript, name, mode,
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on('close', resolve));
  await new Promise((resolve, reject) => {
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('ready')) resolve();
    });
    child.on('error', reject);
    exited.then((status) => reject(new Error(`The mutex holder exited with ${status}: ${stderr}`)));
  });
  return async () => {
    child.stdin.end('\n');
    const status = await exited;
    if (status !== 0) throw new Error(`The mutex holder exited with ${status}: ${stderr}`);
  };
}

/** A digest of every name, size and byte under root, to show that a run folder stayed unchanged. */
export async function treeDigest(root) {
  const hash = createHash('sha256');
  async function walk(dir) {
    const entries = (await readdir(dir, { withFileTypes: true })).map((e) => e.name).sort();
    for (const name of entries) {
      const path = join(dir, name);
      const info = await lstat(path);
      const key = relative(root, path).split('\\').join('/');
      if (info.isDirectory()) {
        hash.update(`dir ${key}\n`);
        await walk(path);
      } else {
        hash.update(`file ${key} ${info.size} ${info.mtimeMs}\n`);
        hash.update(await readFile(path));
      }
    }
  }
  await walk(root);
  return hash.digest('hex');
}
