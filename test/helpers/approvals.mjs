import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tdmsTimeToUnixNs } from './tdms-read.mjs';

const APPROVALS = join(dirname(fileURLToPath(import.meta.url)), '..', 'approvals');

export function approvalName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
    throw new TypeError('approval name must contain only letters, digits, underscores and hyphens');
  }
  return name;
}

function normalize(value, channel = false) {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0';
    if (!Number.isFinite(value)) return String(value);
    return value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (!(value instanceof Map) && Object.keys(value).length === 2
      && typeof value.seconds === 'bigint' && typeof value.fraction === 'bigint') {
    return tdmsTimeToUnixNs(value).toString();
  }
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
  const result = Object.create(null);
  for (const [key, item] of entries) {
    if (channel && key === 'values' && Array.isArray(item)) {
      const values = item.map((v) => normalize(v));
      result.length = values.length;
      result.values = values.length > 64 ? {
        length: values.length,
        first: values.slice(0, 8),
        last: values.slice(-8),
        sha256: createHash('sha256').update(encodeJson(values)).digest('hex'),
      } : values;
    } else if (key === 'channels' && item instanceof Map) {
      result[key] = Object.fromEntries([...item].map(([name, entry]) => [name, normalize(entry, true)]));
    } else {
      result[key] = normalize(item);
    }
  }
  return result;
}

function encode(value, depth = 0) {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError('unsupported approval value');
    return encoded;
  }
  const indent = '  '.repeat(depth);
  const childIndent = '  '.repeat(depth + 1);
  const entries = Array.isArray(value)
    ? value.map((item) => encode(item, depth + 1))
    : Object.keys(value).sort().map((key) => `${JSON.stringify(key)}: ${encode(value[key], depth + 1)}`);
  if (!entries.length) return Array.isArray(value) ? '[]' : '{}';
  return `${Array.isArray(value) ? '[' : '{'}\n${childIndent}${entries.join(`,\n${childIndent}`)}\n${indent}${Array.isArray(value) ? ']' : '}'}`;
}

export function encodeJson(value) {
  return `${encode(normalize(value))}\n`;
}

export function verifyApproval(t, name, value, { kind = 'json' } = {}) {
  approvalName(name);
  if (!['json', 'text', 'web-text'].includes(kind)) throw new TypeError(`unknown approval kind: ${kind}`);
  if (kind !== 'json' && typeof value !== 'string') throw new TypeError('text approval requires a string');
  const ext = kind === 'json' ? 'json' : 'txt';
  const approved = join(APPROVALS, `${name}.approved.${ext}`);
  const received = join(APPROVALS, `${name}.received.${ext}`);
  let text = kind === 'json' ? encodeJson(value) : value.replace(/\r\n?/g, '\n').replace(/\n?$/, '\n');
  if (kind === 'web-text') {
    text = text.replace(/^([ \t]*-[ \t]+[\w-]+(?: "(?:\\.|[^"\\])*")? )\[("(?:\\.|[^"\\])*"|[^\]"\\\n])*\](?= hint=|$)/gm,
      (node, prefix) => {
        const attributes = node.slice(prefix.length + 1, -1);
        return `${prefix}[${attributes.replace(/"(?:\\.|[^"\\])*"|(^|, )ref=e\d+(?=, |$)/g,
          (match, separator) => separator === undefined ? match : `${separator}ref`)}]`;
      });
  }
  const expected = existsSync(approved) ? readFileSync(approved, 'utf8') : null;
  if (expected === text) {
    rmSync(received, { force: true });
    return;
  }
  mkdirSync(APPROVALS, { recursive: true });
  writeFileSync(received, text, 'utf8');
  const expectedLines = expected?.split('\n') ?? [];
  const actualLines = text.split('\n');
  let line = 0;
  while (line < expectedLines.length && line < actualLines.length && expectedLines[line] === actualLines[line]) line += 1;
  assert.fail(`${name}: ${expected === null ? 'baseline missing; ' : ''}first difference at line ${line + 1}\napproved: ${expectedLines[line] ?? '<EOF>'}\nreceived: ${actualLines[line] ?? '<EOF>'}`);
}
