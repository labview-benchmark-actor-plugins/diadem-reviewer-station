// A --import hook for tests: src/dett.mjs's readDettFile gives the decoded trace whose events are in the environment
// variable DRS_TEST_DETT_EVENTS (JSON, each epochUs a decimal string), whatever the run's .det holds, since a .det
// cannot be synthesised (src/synthetic-run.mjs). The module's other exports are the real ones.

import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, nextLoad) {
    if (!/\/src\/dett\.mjs$/.test(url)) return nextLoad(url, context);
    return {
      format: 'module',
      shortCircuit: true,
      source: `export * from ${JSON.stringify(`${url}?real`)};
export async function readDettFile() {
  const events = JSON.parse(process.env.DRS_TEST_DETT_EVENTS).map((event) => ({ ...event, epochUs: BigInt(event.epochUs) }));
  return { isOverflowed: false, startIndex: 0, messageCount: events.length, events };
}
`,
    };
  },
});
