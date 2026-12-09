// A --import hook for tests: src/trace-check.mjs's traceCheckDetails and checkTraces give the real check of the run,
// with the text in the environment variable DRS_TEST_TRACE_SENTINELS (JSON { message, fix, findings }) appended to
// each finding's message and fix, and `findings` added after the real ones, so a test can show what a draft copies
// from a finding and, through checkTraces, that the check it reads holds them. The other exports are the real ones.

import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    if (!/\/src\/trace-check\.mjs$/.test(url)) return nextLoad(url, context);
    const real = JSON.stringify(`${url}?real`);
    return {
      format: 'module',
      shortCircuit: true,
      source: `export * from ${real};
import { FINDING_LEVELS, traceCheckDetails as realDetails } from ${real};
export async function traceCheckDetails(options) {
  const { message, fix, findings: added } = JSON.parse(process.env.DRS_TEST_TRACE_SENTINELS);
  const { check, instants } = await realDetails(options);
  const findings = [...check.findings.map((f) => ({ ...f, message: f.message + message, fix: f.fix + fix })), ...added];
  const verdict = FINDING_LEVELS.find((level) => findings.some((f) => f.level === level)) ?? 'pass';
  return { check: { ...check, verdict, findings }, instants };
}
export async function checkTraces(options) {
  return (await traceCheckDetails(options)).check;
}
`,
    };
  },
});
