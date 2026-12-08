import { COMMANDS } from './agent-contract.mjs';

/**
 * Driver contract, implemented by StubDriver; FC-LAYOUT supplies the DIAdem implementation.
 * All eight methods are async and receive the corresponding validated command arguments.
 *
 * open(args, context) reads/opens one run; returns { state }. The context supplies resolved runDir,
 * stationRoot, stationRunDir, matches(raw, selector), and writeStubReport(kind, payload).
 * The latter accepts { markers, pages, fromS?, untilS? }, with iterable marker/page records,
 * and incrementally writes redacted stub-report@2 JSON, NOT a NI REPORT. Run-wide markers
 * are shared at document level; page.state omits only that list, never its E1 contents.
 *
 * state() -> { instantS, ShownRow, frame, curves, E1, markers } (see docs/agent-api.md).
 * cursorSet(args), cursorStep(args) -> { state, selection? }.
 * markerAdd(args), markerRemove(args) -> { marker, state }; station sidecar only, keep instant. Add through
 * addStationMarker, so a label DIAdem 2026 cannot read is refused with label-unreadable and its one reason.
 * reportCursor() / reportClip(args) -> { path, kind, pageCount, rendered, acceptance }.
 *
 * Throw on refusals/I/O/automation failures; never return success-shaped error data.
 * No output/logging, salt management, reveal switches, network listener or input writes in a driver.
 * evidence is exactly "stub" or "diadem". Neither value asserts laptop acceptance.
 */
export function assertDriver(driver) {
  if (!['stub', 'diadem'].includes(driver?.evidence)
      || Object.values(COMMANDS).some((method) => typeof driver[method] !== 'function')) {
    throw new TypeError('driver must implement every E7 method and declare its evidence kind');
  }
  return driver;
}
