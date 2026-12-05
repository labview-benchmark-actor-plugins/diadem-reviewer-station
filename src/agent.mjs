import { performance } from 'node:perf_hooks';
import { AGENT_RESULT_SCHEMA, AgentError, COMMAND_NAMES, COMMANDS, errorCause, validCommand } from './agent-contract.mjs';
import { assertDriver } from './agent-driver.mjs';
import { AgentStore } from './agent-store.mjs';
import { StubDriver } from './agent-stub.mjs';

export class Agent {
  constructor({ driverFactory = () => new StubDriver(), storeFactory = (args) => new AgentStore(args) } = {}) {
    this.driverFactory = driverFactory;
    this.storeFactory = storeFactory;
    this.pending = Promise.resolve();
  }

  execute(request, raw = undefined) {
    const result = this.pending.then(() => this.run(request, raw));
    // Recover the queue, not the caller's result, after an unexpected rejection.
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async run(request, raw) {
    const started = performance.now();
    const valid = validCommand(request);
    const command = COMMAND_NAMES.includes(request?.command) ? request.command : null;
    let store = this.store ?? this.auditStore;
    let driver = this.driver;
    let log;
    let data = null;
    let exitCode = 0;
    let cause = 'done (stub evidence only; no DIAdem acceptance)';
    let reveal = false;
    let failure;
    try {
      if (!valid) throw new AgentError('invalid-command');
      if (command === 'open') {
        store = this.storeFactory(request.arguments);
        await store.initialize();
        this.auditStore = store;
      }
      if (!store || (command !== 'open' && !driver)) throw new AgentError('not-open');
      await store.readReveal();
      reveal = store.reveal;
      log = await store.startLog();
      if (command === 'open') {
        driver = assertDriver(this.driverFactory());
        data = await driver.open(request.arguments, {
          runDir: store.runDir, stationRoot: store.stationRoot, stationRunDir: store.stationRunDir,
          matches: (value, selector) => store.matches(value, selector),
          writeStubReport: (kind, payload) => store.writeStubReport(kind, payload),
        });
      } else {
        data = await driver[COMMANDS[command]](request.arguments);
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AgentError('driver-failed');
      data = store.protect(data);
      JSON.stringify(data); // Refuse non-JSON driver values before recording a successful command.
      if (command === 'open') {
        this.store = store;
        this.driver = driver;
      }
      if (driver.evidence === 'diadem') cause = 'done (DIAdem driver; acceptance is separate)';
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      ({ cause } = errorCause(failure));
      exitCode = failure.code === 'invalid-command' ? 2 : 1;
    }

    if (failure) {
      reveal = false;
      data = { code: errorCause(failure).code, detail: store?.salt ? store.hash(String(failure.message)) : null };
      // Invalid commands are still audited once there is a safe station context.
      if (!log && store?.salt) {
        try {
          log = await store.startLog();
        } catch (error) {
          cause += `; local log unavailable (${errorCause(error).code})`;
        }
      }
    }
    let logged = false;
    if (log) {
      try {
        try {
          const args = valid ? store.protect(request.arguments, '', reveal)
            : { invalid: store.hash(raw ?? JSON.stringify(request) ?? 'undefined') };
          await store.appendLog(log, {
            command, arguments: args, exitCode, cause, evidence: driver?.evidence ?? 'stub', redacted: !reveal,
            latencyMs: Math.max(0, performance.now() - started),
          });
        } finally {
          await log.handle.close();
        }
        logged = true;
      } catch (error) {
        exitCode = 1;
        cause = errorCause(new AgentError('log-failed')).cause;
        data = { code: 'log-failed', detail: store.hash(String(error.message)), outcomeUnknown: true };
        reveal = false;
      }
    } else if (!cause.includes('local log unavailable')) {
      cause += '; not logged (no safe station context)';
    }
    return {
      schema: AGENT_RESULT_SCHEMA, command, exitCode, cause, evidence: driver?.evidence ?? 'stub',
      redacted: !reveal, logged, data,
    };
  }
}
