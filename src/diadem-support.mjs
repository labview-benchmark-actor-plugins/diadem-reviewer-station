import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import manifest from '../diadem-support.json' with { type: 'json' };
import schema from '../diadem-support.schema.json' with { type: 'json' };
import { validateJsonSchema } from './requirements-schema.mjs';

const execute = promisify(execFile);

/** The station script that reads the 64-bit DIAdem registration for detectDIAdem on Windows. */
export const registrationScript = fileURLToPath(new URL('../tools/diadem-registration.ps1', import.meta.url));

async function readWindowsRegistration() {
  const { stdout } = await execute('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', registrationScript,
  ], {
    encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024,
  });
  return JSON.parse(stdout.replace(/^\uFEFF/, ''));
}

export function validateDIAdemSupport(support) {
  const path = validateJsonSchema(support, schema);
  if (path !== null || support.releases.length === 0
    || new Set(support.releases.map((release) => release.productVersion)).size !== support.releases.length) {
    throw new Error(`Invalid DRS support manifest${path === null ? '' : ` at ${path}`}. Reinstall the pinned station.`);
  }
}

export async function detectDIAdem({
  platform = process.platform,
  readRegistration = readWindowsRegistration,
  support = manifest,
} = {}) {
  validateDIAdemSupport(support);
  if (platform !== 'win32') {
    return { available: false, cause: 'DIAdem requires Windows. Use a supported 64-bit Windows DIAdem installation.' };
  }
  const registration = await readRegistration();
  if (registration === null) {
    return { available: false, cause: 'No 64-bit DIAdem is registered. Install a 64-bit DIAdem release listed in diadem-support.json.' };
  }
  if (!registration || typeof registration.productVersion !== 'string'
    || !Number.isInteger(registration.bitness) || typeof registration.executable !== 'string'
    || !/^[A-Za-z]:\\[^\r\n]*\.exe$/i.test(registration.executable)) {
    throw new Error('Invalid DIAdem registration metadata. Repair the 64-bit DIAdem registration.');
  }
  if (!support.releases.some((release) => release.productVersion === registration.productVersion
    && release.bitness === registration.bitness)) {
    const release = `${registration.productVersion.replace(/\s+/g, ' ').trim().slice(0, 64)} (${registration.bitness}-bit)`;
    return { available: false, cause: `DIAdem ${release} is not a supported release. Install a 64-bit DIAdem release listed in diadem-support.json.` };
  }
  return {
    available: true, productVersion: registration.productVersion,
    bitness: registration.bitness, executable: registration.executable,
  };
}
