import { finished } from 'node:stream';
import { Agent } from './agent.mjs';
import { COMMAND_NAMES, commandSchema, inputSchema } from './agent-contract.mjs';

// The DIAdem driver is loaded only for --driver=diadem, so the stub, --mcp and --help never depend on it.
const diademDriverFactory = async () => (await import('./agent-diadem-driver.mjs')).diademDriverFactory();

const MAX_LINE_BYTES = 1024 * 1024;
const PROTOCOL_VERSIONS = ['2025-06-18', '2024-11-05'];
const decoder = new TextDecoder('utf-8', { fatal: true });
const write = (stream, text) => new Promise((resolve, reject) => {
  const cleanup = finished(stream, { readable: false }, (error) => {
    cleanup();
    reject(error ?? new Error('Output stream closed before the write completed.'));
  });
  if (stream.errored || stream.destroyed || stream.writableEnded) {
    reject(stream.errored ?? new Error('Output stream is not writable.'));
    return;
  }
  try {
    stream.write(text, (error) => {
      if (error) {
        // Keep finished's listener until Writable emits the error after this callback.
        reject(error);
        return;
      }
      cleanup();
      resolve();
    });
  } catch (error) {
    cleanup();
    reject(error);
  }
});
const send = (stream, value) => write(stream, `${JSON.stringify(value)}\n`);

async function* lines(input) {
  let parts = [];
  let length = 0;
  let oversized = false;
  const finish = () => {
    let line;
    try {
      line = oversized ? { error: 'line exceeds byte limit' } : { raw: decoder.decode(Buffer.concat(parts)) };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      line = { error: 'invalid UTF-8' };
    }
    parts = [];
    length = 0;
    oversized = false;
    return line;
  };
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const end = bytes.indexOf(10, start);
      const piece = bytes.subarray(start, end < 0 ? bytes.length : end);
      length += piece.length;
      if (length > MAX_LINE_BYTES) { parts = []; oversized = true; }
      if (!oversized) parts.push(piece);
      if (end < 0) break;
      yield finish();
      start = end + 1;
    }
  }
  if (length || oversized) yield finish();
}

function parse(line) {
  if (line.error) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(line.raw) };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { ok: false };
  }
}

export async function runCli(input, output, agent = new Agent()) {
  let exitCode = 0;
  for await (const line of lines(input)) {
    if (line.raw?.trim() === '') continue;
    const parsed = parse(line);
    const result = await agent.execute(parsed.ok ? parsed.value : null, line.raw ?? line.error);
    await send(output, result);
    exitCode = Math.max(exitCode, result.exitCode);
  }
  return exitCode;
}

const DESCRIPTIONS = {
  stub: 'default driver returns stub evidence, not DIAdem acceptance',
  diadem: 'drives the open DIAdem DRS Review; acceptance is separate',
};

export async function runMcp(input, output, agent = new Agent(), { driver = 'stub' } = {}) {
  let initialized = false;
  let ready = false;
  const fail = (id, code, message, data) => send(output, {
    jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) },
  });
  const reply = (id, result) => send(output, { jsonrpc: '2.0', id, result });
  for await (const line of lines(input)) {
    const parsed = parse(line);
    if (!parsed.ok) {
      await agent.execute(null, line.raw ?? line.error);
      await fail(null, -32700, 'Parse error');
      continue;
    }
    const message = parsed.value;
    if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string'
        || (Object.hasOwn(message, 'id') && typeof message.id !== 'string' && !Number.isSafeInteger(message.id))
        || (message.params !== undefined && (!message.params || typeof message.params !== 'object' || Array.isArray(message.params)))) {
      await fail(null, -32600, 'Invalid Request');
      continue;
    }
    if (!Object.hasOwn(message, 'id')) {
      if (message.method === 'notifications/initialized' && initialized) ready = true;
      continue;
    }
    const { id, method, params = {} } = message;
    if (method === 'initialize') {
      if (initialized || typeof params.protocolVersion !== 'string'
          || !params.clientInfo || typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string'
          || !params.capabilities || typeof params.capabilities !== 'object' || Array.isArray(params.capabilities)) {
        await fail(id, -32602, 'Invalid initialize parameters');
        continue;
      }
      initialized = true;
      await reply(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'drs-local-agent', version: '1.0.0' },
      });
    } else if (method === 'ping') {
      await reply(id, {});
    } else if (!ready) {
      await fail(id, -32002, 'Initialize the server first');
    } else if (method === 'tools/list') {
      if (Object.keys(params).some((key) => key !== '_meta')) {
        await fail(id, -32602, 'Invalid tools/list parameters');
        continue;
      }
      await reply(id, { tools: COMMAND_NAMES.map((name) => ({
        name, description: `Local E7 ${name}; ${DESCRIPTIONS[driver]}.`,
        inputSchema: inputSchema(name), outputSchema: commandSchema.$defs.result,
      })) });
    } else if (method === 'tools/call') {
      const request = Object.keys(params).some((key) => !['name', 'arguments', '_meta'].includes(key)) ? null
        : { command: params.name, arguments: params.arguments === undefined ? {} : params.arguments };
      const result = await agent.execute(request, line.raw);
      if (result.exitCode === 2) await fail(id, -32602, 'Invalid tool name or arguments', result);
      else await reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: result.exitCode !== 0 });
    } else {
      await fail(id, -32601, 'Method not found');
    }
  }
  return 0;
}

export const HELP = `drs-agent [--mcp] [--driver=stub|diadem]
CLI: one JSON command per stdin line, one JSON result per stdout line.
MCP: newline-delimited JSON-RPC 2.0 on stdin/stdout, no network listener.
Commands: ${COMMAND_NAMES.join(', ')}
Start with {"command":"open","arguments":{"runDir":"<run-folder>","stationRoot":"<station-root>"}}.
The default driver (stub) reads converted run.tdms and returns STUB evidence only.
--driver=diadem drives the licensed DIAdem 2026 DRS Review on this Windows station; without it every command
fails with diadem-unavailable, never falling back to the stub. Its report commands answer report-unavailable for now.
Reveal is operator-only: <stationRoot>\\run-<uuid>\\agent\\reveal.json.
See docs/agent-api.md for arguments, errors, redaction and the driver interface.
`;

// argv: optional --mcp and optional --driver=stub|diadem, each at most once, in any order.
function parseArgs(argv) {
  let mcp = false;
  let driver;
  for (const arg of argv) {
    if (arg === '--mcp' && !mcp) mcp = true;
    else if (/^--driver=(stub|diadem)$/.test(arg) && driver === undefined) driver = arg.slice('--driver='.length);
    else return null;
  }
  return { mcp, driver: driver ?? 'stub' };
}

// diademFactory makes the --driver=diadem factory; tests replace its automation, so no test reaches DIAdem.
export async function main(argv, {
  input = process.stdin, output = process.stdout, error = process.stderr, agent, diademFactory = diademDriverFactory,
} = {}) {
  let factory;
  try {
    if (argv.length === 1 && argv[0] === '--help') { await write(output, HELP); return 0; }
    const options = parseArgs(argv);
    if (!options) {
      await write(error, 'drs-agent: use no arguments for CLI JSONL, --mcp, --driver=stub|diadem, or --help; reveal is operator-only\n');
      return 2;
    }
    if (!agent) {
      if (options.driver === 'diadem') factory = await diademFactory();
      agent = new Agent(factory ? { driverFactory: factory } : {});
    }
    return options.mcp ? await runMcp(input, output, agent, options) : await runCli(input, output, agent);
  } catch {
    // Never emit an exception/stack/path on either transport.
    try {
      await write(error, 'drs-agent: stdio or internal failure; no acceptance result\n');
    } catch {
      // Neither output stream is usable; the nonzero process exit is the remaining failure signal.
      return 1;
    }
    return 1;
  } finally {
    factory?.close();
  }
}
