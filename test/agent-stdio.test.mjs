import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { after, before, test } from 'node:test';
import { COMMAND_NAMES, validResult } from '../src/agent-contract.mjs';
import { Agent } from '../src/agent.mjs';
import { StubDriver } from '../src/agent-stub.mjs';
import { main, runCli, runMcp } from '../src/agent-stdio.mjs';
import { LOG_FILE, REVEAL_FILE, SALT_FILE } from '../src/agent-store.mjs';
import { RUN_FILE, STATION_MARKERS_FILE } from '../src/convert.mjs';
import { agentFixture, request, treeDigest } from './helpers/agent-fixture.mjs';
import { workDir } from './helpers/work-dir.mjs';

let work;
let counter = 0;
before(() => { work = workDir('agent-stdio'); });
after(() => work.remove());
const fixture = () => agentFixture(join(work.dir, String(++counter)));
const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const initialize = rpc(1, 'initialize', {
  protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'synthetic-test', version: '1' },
});
const ready = { jsonrpc: '2.0', method: 'notifications/initialized' };
const jsonl = (values) => values.map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join('\n') + '\n';

function child(argv, text, timeout = 0) {
  return new Promise((resolve, reject) => {
    const process = spawn(globalThis.process.execPath, [join('bin', 'drs-agent.mjs'), ...argv], {
      stdio: ['pipe', 'pipe', 'pipe'], timeout,
    });
    let stdout = '';
    let stderr = '';
    process.on('error', reject);
    process.stdout.on('data', (chunk) => { stdout += chunk; });
    process.stderr.on('data', (chunk) => { stderr += chunk; });
    process.on('close', (code) => resolve({ code, stdout, stderr }));
    process.stdin.on('error', (error) => { if (error.code !== 'EPIPE') reject(error); });
    process.stdin.end(text);
  });
}

test('T-023 E7: FIFOs at station input and output paths are refused without stalling either transport',
  { skip: process.platform === 'win32' }, async (t) => {
    const markerLock = `${STATION_MARKERS_FILE}.lock`;
    for (const [name, code] of [
      [LOG_FILE, 'unsafe-path'], [SALT_FILE, 'unsafe-path'], [REVEAL_FILE, 'unsafe-path'],
      [RUN_FILE, 'tdms-invalid'], [STATION_MARKERS_FILE, 'bad-input'], [markerLock, 'busy'],
    ]) {
      await t.test(name, async () => {
        // Use a native temporary filesystem: a Windows-backed checkout cannot create POSIX FIFOs.
        const directory = await mkdtemp(join(tmpdir(), 'drs-agent-fifo-'));
        try {
          const f = await agentFixture(directory);
          assert.equal((await f.agent.execute(request('open', f.args))).exitCode, 0);
          const lockCase = name === markerLock;
          const commands = [request('open', f.args)];
          if (lockCase) {
            const added = await f.agent.execute(request('marker.add', { label: 'invented FIFO fixture marker' }));
            assert.equal(added.exitCode, 0);
            commands.push(request('marker.add', { label: 'blocked by FIFO lock' }),
              request('marker.remove', { id: added.data.marker.id }));
          }
          commands.push(request('state'));
          const expected = lockCase ? [0, 1, 1, 0] : [1, 1];
          const refused = lockCase ? [1, 2] : [0];
          const file = name === SALT_FILE ? join(f.args.stationRoot, name)
            : [RUN_FILE, STATION_MARKERS_FILE, markerLock].includes(name) ? join(f.converted.stationRunDir, name)
            : join(f.converted.stationRunDir, 'agent', name);
          await rm(file, { force: true });
          const made = spawnSync('mkfifo', [file], { encoding: 'utf8' });
          assert.equal(made.status, 0, made.error?.message ?? made.stderr);
          const cli = await child([], jsonl(commands), 10000);
          assert.equal(cli.code, 1, 'a FIFO must fail promptly, not require process termination');
          assert.equal(cli.stderr, '');
          const replies = cli.stdout.trim().split('\n').map(JSON.parse);
          assert.equal(replies.length, commands.length, 'the next request is still processed');
          assert.ok(replies.every(validResult));
          assert.deepEqual(replies.map((reply) => reply.exitCode), expected);
          for (const index of refused) assert.equal(replies[index].data.code, code);
          if (lockCase) assert.deepEqual(replies.at(-1).data, replies[0].data.state);
          const pingId = commands.length + 2;
          const mcp = await child(['--mcp'], jsonl([
            initialize, ready, ...commands.map((command, i) =>
              rpc(i + 2, 'tools/call', { name: command.command, arguments: command.arguments })), rpc(pingId, 'ping'),
          ]), 10000);
          assert.equal(mcp.code, 0, 'a refused path must not stall MCP');
          assert.equal(mcp.stderr, '');
          const rpcReplies = mcp.stdout.trim().split('\n').map(JSON.parse);
          const results = rpcReplies.slice(1, -1).map((reply) => reply.result.structuredContent);
          assert.ok(results.every(validResult));
          assert.deepEqual(results.map((reply) => reply.exitCode), expected);
          for (const index of refused) assert.equal(results[index].data.code, code);
          if (lockCase) assert.deepEqual(results.at(-1).data, results[0].data.state);
          assert.deepEqual(rpcReplies.at(-1), { jsonrpc: '2.0', id: pingId, result: {} });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });
    }
  });

test('T-023 E7: actual CLI process exposes the command contract as stateful JSONL and returns its worst exit code', async () => {
  const f = await fixture();
  const before = await treeDigest(f.run.runDir);
  const result = await child([], jsonl([
    request('open', { ...f.args, instantS: 0.2 }), request('state'),
    request('cursor.set', { instantS: 0.1 }), request('cursor.step', { by: 'frame', direction: 'next' }),
    request('marker.add', { label: 'invented CLI label' }), request('marker.remove', { id: 'fixture-middle' }),
    request('report.cursor'), request('report.clip', { fromMarkerId: 'fixture-start', toMarkerId: 'fixture-end' }),
    'invented private malformed JSON', request('state'),
  ]));
  assert.equal(result.code, 2);
  assert.equal(result.stderr, '');
  const replies = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(replies.length, 10);
  assert.ok(replies.every(validResult));
  assert.deepEqual(replies.map((reply) => reply.exitCode), [0, 0, 0, 0, 0, 1, 0, 0, 2, 0]);
  assert.equal(replies[0].data.state.ShownRow, 4);
  assert.equal(replies[3].data.state.ShownRow, 4);
  assert.equal(replies[7].data.pageCount, 4);
  assert.equal(result.stdout.includes('invented CLI label'), false);
  assert.equal(result.stdout.includes('invented private malformed JSON'), false);
  assert.equal((await readFile(join(f.converted.stationRunDir, 'agent', LOG_FILE), 'utf8')).trim().split('\n').length, 10);
  assert.deepEqual(await treeDigest(f.run.runDir), before);
});

test('T-023 E7: actual MCP process negotiates, advertises the same eight tools, and prints only protocol messages', async () => {
  const f = await fixture();
  const result = await child(['--mcp'], jsonl([
    rpc(0, 'tools/list'), initialize, ready, rpc(2, 'tools/list'), rpc(3, 'ping'),
    rpc(4, 'tools/call', { name: 'open', arguments: { ...f.args, instantS: 0.2 } }),
    rpc(5, 'tools/call', { name: 'state' }),
    rpc(6, 'tools/call', { name: 'cursor.step', arguments: { by: 'visa', direction: 'next', minimumDurationS: 0.002 } }),
    rpc(7, 'tools/call', { name: 'cursor.set', arguments: { instantS: 0.2 } }),
    rpc(8, 'tools/call', { name: 'marker.add', arguments: { label: 'invented MCP label' } }),
    rpc(9, 'tools/call', { name: 'marker.remove', arguments: { id: 'fixture-middle' } }),
    rpc(10, 'tools/call', { name: 'report.cursor' }),
    rpc(11, 'tools/call', { name: 'report.clip', arguments: { fromMarkerId: 'fixture-start', toMarkerId: 'fixture-end' } }),
    rpc(12, 'tools/call', { name: 'invented secret tool', arguments: {} }),
    rpc(13, 'tools/call', { name: 'open', arguments: { ...f.args, reveal: true } }),
    rpc(14, 'invented secret method'), '{not JSON Invented VI 1.vi',
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 12, reason: 'invented' } },
    rpc(15, 'ping'),
  ]));
  assert.equal(result.code, 0, 'tool errors do not terminate the MCP server');
  assert.equal(result.stderr, '');
  const replies = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(replies.length, 17, 'no response to either notification');
  const at = (id) => replies.find((reply) => reply.id === id);
  assert.equal(at(0).error.code, -32002);
  assert.equal(at(1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(at(2).result.tools.map((tool) => tool.name), COMMAND_NAMES);
  for (const tool of at(2).result.tools) assert.equal(tool.inputSchema.type, 'object');
  assert.deepEqual(at(3).result, {});
  for (let id = 4; id <= 11; id += 1) {
    const value = at(id).result;
    assert.deepEqual(JSON.parse(value.content[0].text), value.structuredContent);
    assert.ok(validResult(value.structuredContent));
    assert.equal(value.isError, id === 9);
  }
  assert.equal(at(6).result.structuredContent.data.state.instantS, 0.7);
  assert.equal(at(11).result.structuredContent.data.pageCount, 4);
  assert.equal(at(12).error.code, -32602);
  assert.equal(at(13).error.data.exitCode, 2);
  assert.equal(at(14).error.code, -32601);
  assert.equal(at(null).error.code, -32700);
  assert.deepEqual(at(15).result, {});
  for (const name of ['invented MCP label', 'invented secret tool', 'invented secret method', 'Invented VI 1.vi']) {
    assert.equal(result.stdout.includes(name), false);
  }
});

test('T-023 E7: CLI and MCP dispatch the exact same successful and failing commands, including removal', async () => {
  const f = await fixture();
  const commands = [
    request('open', { ...f.args, instantS: 0.2 }), request('state'),
    request('cursor.set', { markerId: 'fixture-start' }),
    request('cursor.step', { by: 'dett', direction: 'next', eventType: 26 }),
    request('marker.add', { label: 'invented transport parity' }),
    request('marker.remove', { id: 'invented-transport-marker' }),
    request('report.cursor'), request('report.clip', { fromMarkerId: 'fixture-start', toMarkerId: 'fixture-end' }),
    request('cursor.set', { instantS: 0, markerId: 'fixture-start' }),
  ];
  const run = async (transport, input) => {
    let text = '';
    const output = new Writable({ write(chunk, encoding, callback) { text += chunk.toString(); callback(); } });
    const agent = new Agent({ driverFactory: () => new StubDriver({ markerId: () => 'invented-transport-marker' }) });
    await transport(Readable.from([input]), output, agent);
    return text.trim().split('\n').map(JSON.parse);
  };
  const cli = await run(runCli, jsonl(commands));
  const mcp = await run(runMcp, jsonl([initialize, ready, ...commands.map((command, i) =>
    rpc(i + 10, 'tools/call', { name: command.command, arguments: command.arguments }))]));
  const values = mcp.slice(1).map((reply) => reply.result?.structuredContent ?? reply.error.data);
  for (const index of [6, 7]) {
    assert.match(cli[index].data.path, /^h:[0-9a-f]{12}$/);
    assert.match(values[index].data.path, /^h:[0-9a-f]{12}$/);
    cli[index].data.path = '<station-report>';
    values[index].data.path = '<station-report>';
  }
  assert.deepEqual(cli, values);
  assert.equal(cli[5].exitCode, 0);
  assert.equal(cli[6].data.rendered, false);
  assert.equal(values[6].data.rendered, false);
});

test('T-023 E7: stdio rejects oversized, invalid UTF-8 and malformed envelopes and continues cleanly', async () => {
  const input = Buffer.concat([
    Buffer.from(jsonl([initialize, ready])),
    Buffer.alloc(1024 * 1024 + 1, 120), Buffer.from('\n'),
    Buffer.from([0xff, 10]),
    Buffer.from(jsonl([[], { jsonrpc: '2.0', id: null, method: 'ping' }, rpc(3, 'ping')])),
  ]);
  const result = await child(['--mcp'], input);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const replies = result.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(replies.slice(1, -1).map((reply) => reply.error.code), [-32700, -32700, -32600, -32600]);
  assert.deepEqual(replies.at(-1), { jsonrpc: '2.0', id: 3, result: {} });
  const usage = await child(['--reveal=Invented VI 1.vi'], '');
  assert.equal(usage.code, 2);
  assert.equal(usage.stdout, '');
  assert.equal(usage.stderr.includes('Invented VI'), false);
});

test('T-023 E7: transport I/O failures are nonzero with no exception, stack or private path on stdout/stderr', async () => {
  const sink = () => new Writable({ write(chunk, encoding, callback) { callback(); } });
  for (const failing of ['input', 'output']) {
    let stderr = '';
    const error = new Writable({ write(chunk, encoding, callback) { stderr += chunk; callback(); } });
    const input = failing === 'input' ? Readable.from((async function* () { throw new Error('Invented VI at private path'); })())
      : Readable.from([JSON.stringify(request('state')) + '\n']);
    const output = failing === 'output' ? new Writable({
      write(chunk, encoding, callback) { callback(new Error('Invented VI at private path')); },
    }) : sink();
    assert.equal(await main([], { input, output, error }), 1);
    assert.equal(stderr, 'drs-agent: stdio or internal failure; no acceptance result\n');
  }
});

test('T-023 E7: failed or closed streams cannot leave CLI or MCP callers pending', async (t) => {
  const failedStream = async () => {
    const stream = new Writable({
      write(chunk, encoding, callback) { callback(new Error('invented private transport detail')); },
    });
    await new Promise((resolve) => {
      stream.once('error', resolve);
      stream.write('prior write');
    });
    return stream;
  };
  for (const args of [[], ['--mcp']]) {
    for (const failure of ['already-failed', 'closes-during-write', 'both-failed']) {
      await t.test(`${args[0] ?? 'CLI'} ${failure}`, { timeout: 1000 }, async () => {
        const output = failure === 'closes-during-write'
          ? new Writable({ write() { this.destroy(); } }) : await failedStream();
        let stderr = '';
        const error = failure === 'both-failed' ? await failedStream()
          : new Writable({ write(chunk, encoding, callback) { stderr += chunk; callback(); } });
        const input = Readable.from([jsonl(args.length ? [initialize] : [request('state')])]);
        assert.equal(await main(args, { input, output, error }), 1);
        assert.equal(stderr, failure === 'both-failed' ? ''
          : 'drs-agent: stdio or internal failure; no acceptance result\n');
        await new Promise(setImmediate);
        for (const stream of [output, error]) {
          for (const event of ['error', 'close', 'end', 'finish']) assert.equal(stream.listenerCount(event), 0);
        }
      });
    }
  }
});
