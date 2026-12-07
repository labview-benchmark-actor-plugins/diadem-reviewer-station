import schema from './agent-command.schema.json' with { type: 'json' };
import { assertSupportedSchema, validateSchema } from './json-schema.mjs';
import { UNREADABLE_LABEL } from './convert.mjs';

export const AGENT_RESULT_SCHEMA = 'diadem-reviewer-station/agent-result@1';
export const COMMANDS = Object.freeze({
  open: 'open',
  'cursor.set': 'cursorSet',
  'cursor.step': 'cursorStep',
  state: 'state',
  'marker.add': 'markerAdd',
  'marker.remove': 'markerRemove',
  'report.cursor': 'reportCursor',
  'report.clip': 'reportClip',
});
export const COMMAND_NAMES = Object.freeze(Object.keys(COMMANDS));
export const commandSchema = schema;
assertSupportedSchema(schema);

export const validCommand = (request) => validateSchema(request, schema) === null;
export const validResult = (result) => validateSchema(result, schema.$defs.result, schema) === null;
export const validInstant = (value) => validateSchema(value, schema.$defs.instant, schema) === null;

export function inputSchema(command) {
  return { ...schema.$defs[command], $defs: { instant: schema.$defs.instant, selector: schema.$defs.selector } };
}

export class AgentError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const CAUSES = Object.freeze({
  'invalid-command': 'invalid command or arguments; follow agent-command@1; reveal is operator-only',
  'not-open': 'no open run; use open first',
  'bad-run-folder': 'invalid run folder; give an existing run-<uuid> folder',
  'bad-json': 'invalid station JSON; repair the station sidecar before retrying',
  'bad-input': 'invalid station input; check marker fields and converted data before retrying',
  'unknown-schema': 'unsupported station schema; use a supported converter and sidecar schema',
  'root-in-run': 'unsafe station destination; choose a separate station root',
  'unsafe-path': 'unsafe station file or link; use regular files inside the station root',
  'salt-invalid': 'invalid station salt; restore its original 32 bytes; do not rotate it to hide an error',
  'reveal-invalid': 'invalid operator reveal file; use only {"revealNames":true} or {"revealNames":false}',
  'tdms-invalid': 'invalid or pre-FC-INDEX run.tdms; reconvert the run before opening',
  'marker-not-found': 'marker selector must identify exactly one marker',
  'station-marker-not-found': 'only an unambiguous station marker can be removed',
  'label-unreadable': UNREADABLE_LABEL,
  'step-boundary': 'no matching step in that direction; cursor is unchanged',
  'clip-order': 'clip end precedes its start; choose ordered markers',
  'empty-clip': 'no written frames in the closed marker interval',
  'busy': 'station files are busy; wait for the writer; do not remove its lock',
  'log-failed': 'local command logging failed; command may have completed; inspect station state before retrying',
  'io-failed': 'local I/O failed; check station permissions and required files before retrying',
  'driver-failed': 'driver failed; inspect station state before retrying',
  'diadem-unavailable': 'no 64-bit DIAdem automation on this host; use the stub driver or a licensed DIAdem 2026 station',
  'diadem-busy': 'DIAdem session not usable, or the first call after a stopped one (diadem-timeout or a lost child) in this Node.js process; inspect DIAdem, close other DIAdem instances, data or launches, then retry; after a Node.js restart the operator inspects DIAdem',
  'diadem-failed': 'DIAdem automation failed; see the DIAdem window, inspect station state before retrying',
  'diadem-timeout': 'DIAdem did not answer within the call deadline; the automation child was stopped; the next call is refused once as diadem-busy; inspect DIAdem before retrying',
  'not-review-layout': "DIAdem does not show this run's DRS Review; activate its sheet or open the run again",
  'diadem-mismatch': "DIAdem's cursor or E1 state disagrees with run.tdms; close DIAdem without saving and open the run again",
  'review-stale': 'station markers changed outside the open review; close DIAdem without saving and open the run again',
  'report-unavailable': 'DIAdem REPORT output is not wired in this driver yet; no report was written',
});

export function errorCause(error) {
  const code = Object.hasOwn(CAUSES, error?.code) ? error.code
    : typeof error?.code === 'string' && /^E[A-Z]+$/.test(error.code) ? 'io-failed' : 'driver-failed';
  return { code, cause: CAUSES[code] };
}
