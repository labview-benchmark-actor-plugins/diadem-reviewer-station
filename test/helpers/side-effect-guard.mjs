// Loaded with `node --import` (or NODE_OPTIONS) before a station command, this hook denies and records every file
// system write and every network use of the Node.js process: a transient file that is created and removed again, a
// permission change through a read-only file handle, or a request to loopback, leaves no trace in a tree digest but
// is caught here. At exit it writes { pid, violations } as JSON to DRS_SIDE_EFFECT_LOG, a path outside the trees
// under test. Reads stay allowed.
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const logPath = process.env.DRS_SIDE_EFFECT_LOG;
const writeLog = fs.writeFileSync;
const violations = [];
let armed = true;

function deny(what) {
  violations.push(what);
  const error = new Error(`side effect denied by the test guard: ${what}`);
  error.code = 'EDRSSIDEEFFECT';
  throw error;
}

function guard(target, name, label, allowed = () => false) {
  const original = target?.[name];
  if (typeof original !== 'function') return;
  target[name] = function guarded(...args) {
    if (armed && !allowed(...args)) deny(label);
    return original.apply(this, args);
  };
}

const MUTATORS = [
  'writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'rename', 'copyFile', 'cp', 'symlink',
  'link', 'truncate', 'ftruncate', 'utimes', 'futimes', 'lutimes', 'chmod', 'fchmod', 'lchmod', 'chown', 'fchown',
  'lchown', 'createWriteStream',
];
for (const name of MUTATORS) {
  guard(fs, name, `fs.${name}`);
  guard(fs, `${name}Sync`, `fs.${name}Sync`);
  guard(fsp, name, `fs.promises.${name}`);
}

const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
const openAllowed = (_path, flags) => {
  if (flags === undefined || flags === null || typeof flags === 'function') return true;
  return typeof flags === 'number'
    ? (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) === 0
    : /^(r|rs|sr)$/.test(String(flags));
};
guard(fs, 'open', 'fs.open for writing', openAllowed);
guard(fs, 'openSync', 'fs.openSync for writing', openAllowed);
guard(fsp, 'open', 'fs.promises.open for writing', openAllowed);
// A handle opened for reading may still change its file's metadata (chmod, chown and utimes work on a read-only
// descriptor), so every mutating FileHandle method is guarded on the class that fs.promises.open returns.
const probe = await fsp.open(fileURLToPath(import.meta.url), 'r');
const fileHandle = Object.getPrototypeOf(probe);
await probe.close();
for (const name of ['chmod', 'chown', 'utimes', 'truncate', 'write', 'writev', 'writeFile', 'appendFile', 'createWriteStream']) {
  guard(fileHandle, name, `FileHandle.${name}`);
}
// Only the process's own stdout and stderr may be written by descriptor.
const stdio = (fd) => fd === 1 || fd === 2;
for (const name of ['write', 'writeSync', 'writev', 'writevSync']) guard(fs, name, `fs.${name}`, stdio);

guard(net, 'connect', 'net.connect');
guard(net, 'createConnection', 'net.createConnection');
guard(net.Socket.prototype, 'connect', 'net.Socket.connect');
guard(net.Server.prototype, 'listen', 'net.Server.listen');
guard(tls, 'connect', 'tls.connect');
guard(http, 'request', 'http.request');
guard(http, 'get', 'http.get');
guard(https, 'request', 'https.request');
guard(https, 'get', 'https.get');
guard(http2, 'connect', 'http2.connect');
guard(dgram, 'createSocket', 'dgram.createSocket');
for (const name of Object.keys(dns)) {
  if (/^(lookup|lookupService|resolve.*|reverse)$/.test(name)) guard(dns, name, `dns.${name}`);
}
for (const name of Object.keys(dns.promises)) {
  if (/^(lookup|lookupService|resolve.*|reverse)$/.test(name)) guard(dns.promises, name, `dns.promises.${name}`);
}
guard(globalThis, 'fetch', 'fetch');
if (typeof globalThis.WebSocket === 'function') {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = function WebSocket() {
    deny('WebSocket');
    return new original(...arguments);
  };
}
syncBuiltinESMExports();

process.on('exit', () => {
  armed = false;
  if (logPath) writeLog(logPath, JSON.stringify({ pid: process.pid, violations }));
});
