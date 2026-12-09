// The text exports of a run's traces (ADR-0005, ADR-0014): DETT's `.txt` export, joined row by row to a `.det` when
// present, and NI I/O Trace's XML and CSV exports. Their times are local times of day with no date and no offset:
//   - the DETT pair states the UTC offset (each row's local time of day against its event's UTC time in the .det);
//   - otherwise LBA's capture metadata or an explicit --utc-offset supplies it; the converting machine's time zone
//     is never used;
//   - a time of day takes the date that puts it within 12 hours of T0 in local time; I/O Trace calls are first
//     measured in the order recorded, and only the first is dated that way, the others following it.
// Each export is read like a .det (src/bounded-read.mjs): stat first, then a read bounded by TEXT_EXPORT_MAX_MIB.

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readBounded, wholeBytes } from './bounded-read.mjs';
import { ConvertRefusal, refuse } from './refusal.mjs';

/** The largest text export the converter reads. No requirement sizes it; it is the .det input limit (ADR-0003). */
export const TEXT_EXPORT_MAX_MIB = 256;
export const UTC_OFFSET_RANGE_MINUTES = Object.freeze({ min: -12 * 60, max: 14 * 60 });
/** Pair-derived offsets in (min, max] are a whole day from one in (-12:00, -10:00], so the pair cannot tell them apart (ADR-0005). */
export const AMBIGUOUS_UTC_OFFSET_MINUTES = Object.freeze({ min: 12 * 60, max: 14 * 60 });
/** How far a DETT text row's time may be from its event's, after the offset (DRS-REQ-009). */
export const JOIN_TOLERANCE_NS = 1000n;
/** How far an I/O Trace call's start may be before the latest start before it and still be out of order (ADR-0005). */
export const OUT_OF_ORDER_TOLERANCE_NS = 1_000_000_000n;

const NS_PER_S = 1_000_000_000n;
const NS_PER_MIN = 60n * NS_PER_S;
const HALF_DAY_NS = 12n * 3600n * NS_PER_S;
const DAY_NS = 2n * HALF_DAY_NS;
const MINUTES_PER_DAY = 24n * 60n;

const mod = (value, m) => ((value % m) + m) % m;
/** The representative of `ns` modulo a day in (-12 h, +12 h]. */
const wrapHalfDay = (ns) => {
  const r = mod(ns, DAY_NS);
  return r > HALF_DAY_NS ? r - DAY_NS : r;
};
const abs = (value) => (value < 0n ? -value : value);

const TIME_OF_DAY = /^(\d{1,2}):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?$/;
// NI I/O Trace writes its XML times in the writer's regional format, so a comma may stand before the fraction (#106).
const IO_TRACE_XML_TIME = /^(\d{1,2}):([0-5]\d):([0-5]\d)(?:([.,])(\d{1,9}))?$/;
const THREAD_ID = /^\d{1,15}$/;

const nsOfDay = (h, m, s, fraction = '') =>
  Number(h) > 23 ? null : ((BigInt(h) * 60n + BigInt(m)) * 60n + BigInt(s)) * NS_PER_S + BigInt(fraction.padEnd(9, '0'));

/** A time of day `h:mm:ss[.fffffffff]` as BigInt nanoseconds after midnight, or null when it is not one. */
export function parseTimeOfDay(text) {
  const m = typeof text === 'string' ? TIME_OF_DAY.exec(text) : null;
  return m === null ? null : nsOfDay(m[1], m[2], m[3], m[4]);
}

/**
 * An NI I/O Trace XML time `h:mm:ss[.fffffffff]` or `h:mm:ss[,fffffffff]` as { ns, separator }, the separator being
 * '.', ',' or null for whole seconds; null when it is not one. DETT text and CSV times stay period-only (ADR-0014).
 */
function parseIoTraceXmlTime(text) {
  const m = typeof text === 'string' ? IO_TRACE_XML_TIME.exec(text) : null;
  const ns = m === null ? null : nsOfDay(m[1], m[2], m[3], m[5]);
  return ns === null ? null : { ns, separator: m[4] ?? null };
}

const separatorName = (separator) => (separator === ',' ? 'a comma' : 'a period');

function formatTimeOfDay(ns) {
  const day = mod(ns, DAY_NS);
  const s = day / NS_PER_S;
  const two = (n) => String(n).padStart(2, '0');
  return `${two(s / 3600n)}:${two((s / 60n) % 60n)}:${two(s % 60n)}.${String(day % NS_PER_S).padStart(9, '0')}`;
}

const formatDuration = (ns) => `${ns < 0n ? '-' : ''}${Number(abs(ns)) / 1000} µs`;

function quotedField(text) {
  if (text.length <= 40) return JSON.stringify(text);
  return `${JSON.stringify(text.slice(0, 40))}... (${text.length} characters total)`;
}

const UTC_OFFSET = /^([+-])(\d{2}):([0-5]\d)$/;

/** Minutes east of UTC for `+hh:mm` or `-hh:mm`, from -12:00 to +14:00; a RangeError otherwise. */
export function parseUtcOffset(text) {
  const m = typeof text === 'string' ? UTC_OFFSET.exec(text.trim()) : null;
  const minutes = m === null ? Number.NaN : (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) + 0;
  checkUtcOffset(minutes, `--utc-offset ${JSON.stringify(text)}`);
  return minutes;
}

/** Refuse a UTC offset in minutes that is not a whole number from -12:00 to +14:00, with a RangeError. */
export function checkUtcOffset(minutes, what = 'the UTC offset') {
  const { min, max } = UTC_OFFSET_RANGE_MINUTES;
  if (!(Number.isInteger(minutes) && minutes >= min && minutes <= max)) {
    throw new RangeError(`${what} must be +hh:mm or -hh:mm, from -12:00 to +14:00`);
  }
}

export function formatUtcOffset(minutes) {
  const size = Math.abs(minutes);
  return `${minutes < 0 ? '-' : '+'}${String(Math.floor(size / 60)).padStart(2, '0')}:${String(size % 60).padStart(2, '0')}`;
}

// ignoreBOM: readTextExport strips one BOM itself; the decoder must not strip a second.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Read a text export of at most `maxBytes` (stat first, then a bounded read) and decode it: UTF-8 with or without a
 * BOM, or Windows-1252 when `windows1252` allows it and the bytes are not UTF-8. A file over the limit is refused
 * with `limit-input`, naming it; a `maxBytes` that is not a nonnegative whole number of bytes is refused with a
 * RangeError before the file is stat'ed. `fs` replaces node:fs/promises' stat and open in tests.
 */
export async function readTextExport(path, { windows1252 = false, maxBytes = TEXT_EXPORT_MAX_MIB * 1024 * 1024, fs } = {}) {
  wholeBytes(maxBytes, 'maxBytes');
  const bytes = await readBounded(path, maxBytes, {
    fs,
    tooLarge: (detail) => new ConvertRefusal('limit-input', `${path}: the text export is ${detail}; the converter reads text exports of at most ${maxBytes} bytes`),
  });
  const body = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  try {
    return UTF8.decode(body);
  } catch {
    if (windows1252) return new TextDecoder('windows-1252').decode(body);
    return refuse('bad-export', `${path} is not UTF-8 text`);
  }
}

// ---- DETT's text export ----

const ROW_NUMBER = /^\d{1,15}$/;
const CPU_ID = /^\d{1,9}$/;

/**
 * `maxRows` when it is a row limit, a nonnegative safe integer, or Infinity when it is undefined (no limit); anything
 * else is refused with a RangeError.
 */
function rowLimit(maxRows) {
  if (maxRows === undefined) return Number.POSITIVE_INFINITY;
  if (!(Number.isSafeInteger(maxRows) && maxRows >= 0)) throw new RangeError('maxRows must be a nonnegative whole number of rows');
  return maxRows;
}

/**
 * Parse a DETT text export with the default columns, tab-separated and with no header (ADR-0014): number, time of
 * day, VI, event, thread ID, CPU ID and details. A time that is not an absolute time of day is refused (ADR-0005).
 * The text is scanned line by line, without splitting it. Parsing stops at the first row that does not parse, which
 * is returned as `pending` ({ index, refusal }) rather than thrown, so that joinDettText refuses the first bad row
 * whether it is bad to parse or to pair (DRS-REQ-009); it also stops after `maxRows` rows (joinDettText needs one more
 * than the .det's events; omitted, no limit). The rest is only counted:
 * rowCount is every row of the export.
 */
export function parseDettText(text, file, { maxRows: rowsGiven } = {}) {
  const maxRows = rowLimit(rowsGiven);
  const rows = [];
  let pending = null;
  let rowCount = 0;
  let from = 0;
  while (from < text.length) {
    const nl = text.indexOf('\n', from);
    if (pending === null && rows.length < maxRows) {
      const end = nl === -1 ? text.length : nl > from && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      try {
        rows.push(parseDettRow(text.slice(from, end), `${file} row ${rowCount} (line ${rowCount + 1})`));
      } catch (error) {
        if (!(error instanceof ConvertRefusal)) throw error;
        pending = { index: rowCount, refusal: error };
      }
    }
    rowCount += 1;
    from = nl === -1 ? text.length : nl + 1;
  }
  return { rows, pending, rowCount };
}

function parseDettRow(line, where) {
  // Only the first six tabs are located: the details keep any further tabs, as split('\t') and join('\t') would.
  const fields = [];
  let from = 0;
  while (fields.length < 6) {
    const tab = line.indexOf('\t', from);
    if (tab === -1) break;
    fields.push(line.slice(from, tab));
    from = tab + 1;
  }
  fields.push(line.slice(from));
  if (fields.length < 7) refuse('bad-export', `${where} has ${fields.length} tab-separated fields; DETT's text export with the default columns has 7 (ADR-0014)`);
  const [number, time, vi, event, threadId, cpuId, details] = fields;
  if (!ROW_NUMBER.test(number)) refuse('bad-export', `${where} has the number ${quotedField(number)}, not a row number`);
  const timeOfDayNs = parseTimeOfDay(time);
  if (timeOfDayNs === null) {
    refuse('relative-time', `${where} has the time ${quotedField(time)}, not an absolute time of day hh:mm:ss.fffffff; export the trace again with DETT's absolute time format (ADR-0005, ADR-0014)`);
  }
  const parsedThreadId = THREAD_ID.test(threadId) ? Number(threadId) : null;
  return {
    number: Number(number), time, timeOfDayNs, vi, event,
    threadID: Number.isSafeInteger(parsedThreadId) ? parsedThreadId : null,
    cpuId: CPU_ID.test(cpuId) ? Number(cpuId) : null,
    details,
  };
}

const TIMESTAMP = /^(\d{1,29})(?:\.(\d{1,28}))?$/;

/** A first row within 1 µs of midnight could be the zero origin of a relative DETT export. */
export function dettFirstAtMidnight(rows) {
  return rows.length > 0 && abs(wrapHalfDay(rows[0].timeOfDayNs)) <= JOIN_TOLERANCE_NS;
}

/** An event's UTC time of day in ns: from its exact TimeStamp text (seconds since 1904-01-01 UTC), else from epochUs. */
function eventUtcTimeOfDay(event, detFile, k) {
  const m = typeof event?.timeStamp === 'string' ? TIMESTAMP.exec(event.timeStamp) : null;
  if (m !== null) {
    const fraction = m[2] ?? '';
    let ns = BigInt(m[1]) * NS_PER_S + BigInt(fraction.slice(0, 9).padEnd(9, '0'));
    if (fraction.length > 9 && fraction[9] >= '5') ns += 1n;
    // 1904-01-01 and 1970-01-01 both start a UTC day, so seconds since either give the same time of day.
    return mod(ns, DAY_NS);
  }
  if (typeof event?.epochUs === 'bigint') return mod(event.epochUs * 1000n, DAY_NS);
  return refuse('bad-input', `event ${k} of ${detFile} has no time`);
}

/**
 * The offset in minutes that a local time of day `localNs` has against the UTC time of day `utcNs`, in
 * (-12:00, +14:00]; one in AMBIGUOUS_UTC_OFFSET_MINUTES may also be the offset a day less (the converter refuses it).
 */
function offsetMinutesOf(localNs, utcNs) {
  let minutes = mod((mod(localNs - utcNs, DAY_NS) + NS_PER_MIN / 2n) / NS_PER_MIN, MINUTES_PER_DAY);
  if (minutes > BigInt(UTC_OFFSET_RANGE_MINUTES.max)) minutes -= MINUTES_PER_DAY;
  return Number(minutes);
}

/**
 * Join a DETT text export to its .det, row by row (DRS-REQ-008, DRS-REQ-009): every row's number must be its
 * position, every row must give the same UTC offset, and its time, after the offset, must be within 1 µs of its
 * event's; the counts must match and the events must span at most 12 hours. Refusals name the first bad row.
 * Returns the .det's events with the row's VI, event, details and CPU ID, the offset in minutes (null when empty), and
 * firstAtMidnight: whether the first row is within 1 µs of 00:00:00, as a relative export's is.
 */
export function joinDettText(trace, { rows, pending, rowCount }, { detFile, txtFile }) {
  const events = Array.isArray(trace?.events) ? trace.events : [];
  const n = Math.min(events.length, rowCount);
  let offsetMinutes = null;
  for (let k = 0; k < n; k += 1) {
    if (pending?.index === k) throw pending.refusal;
    const row = rows[k];
    const where = `${txtFile} row ${k} (line ${k + 1})`;
    if (row.number !== k) refuse('dett-pair', `${where} is numbered ${row.number}; it must be numbered ${k}, its position, to join event ${k} of ${detFile} (DRS-REQ-009)`);
    const utcNs = eventUtcTimeOfDay(events[k], detFile, k);
    const rowOffset = offsetMinutesOf(row.timeOfDayNs, utcNs);
    if (offsetMinutes === null) {
      offsetMinutes = rowOffset;
    } else if (rowOffset !== offsetMinutes) {
      refuse(
        'utc-offset-changes',
        `${where}: the UTC offset changes from ${formatUtcOffset(offsetMinutes)} to ${formatUtcOffset(rowOffset)} (local ${row.time}, ` +
          `UTC ${formatTimeOfDay(utcNs)} in ${detFile}); an export across a change of offset, such as to or from daylight saving time, is refused (ADR-0005)`,
      );
    }
    const residual = wrapHalfDay(row.timeOfDayNs - BigInt(offsetMinutes) * NS_PER_MIN - utcNs);
    if (abs(residual) > JOIN_TOLERANCE_NS) {
      refuse(
        'dett-pair',
        `${where} has the time ${row.time}, ${formatDuration(residual)} from event ${k} of ${detFile} at UTC${formatUtcOffset(offsetMinutes)}; ` +
          `a row must be within 1 µs of its event (DRS-REQ-009). An export in relative time does not match: export it again with DETT's absolute time format (ADR-0005)`,
      );
    }
  }
  if (events.length !== rowCount) {
    if (pending?.index === n) throw pending.refusal;
    const where = `${txtFile} row ${n} (line ${n + 1})`;
    refuse(
      'dett-pair',
      rowCount < events.length
        ? `${where} is missing: ${txtFile} has ${rowCount} rows and ${detFile} ${events.length} events (DRS-REQ-009)`
        : `${where} has no event: ${txtFile} has ${rowCount} rows and ${detFile} ${events.length} events (DRS-REQ-009)`,
    );
  }
  if (n > 0) {
    let first = events[0].epochUs;
    let last = first;
    for (const e of events) {
      if (e.epochUs < first) first = e.epochUs;
      if (e.epochUs > last) last = e.epochUs;
    }
    if ((last - first) * 1000n > HALF_DAY_NS) refuse('time-span', `${txtFile}: its times span more than 12 hours, so their dates would be ambiguous (ADR-0005)`);
  }
  const joined = events.map((e, k) => {
    const row = rows[k];
    return { ...e, vi: row.vi, event: row.event, details: row.details, ...(row.cpuId === null ? {} : { cpuId: row.cpuId }) };
  });
  // A relative export starts at 00:00:00, so a first row there could be one that the 1 µs check passes (ADR-0005).
  const firstAtMidnight = dettFirstAtMidnight(rows);
  return { events: joined, offsetMinutes, firstAtMidnight };
}

// ---- NI I/O Trace's XML export ----

// The elements of the operator's exports (ADR-0014, decision 4): where each may be, the attributes it needs and
// whether it holds text. Any other element is refused.
const XML_ELEMENTS = Object.freeze({
  iotracelog: { parents: [null], attributes: [], text: false },
  call: { parents: ['iotracelog'], attributes: ['type', 'description', 'process', 'thread'], text: false },
  status: { parents: ['call'], attributes: ['code', 'name'], text: true },
  input: { parents: ['call'], attributes: ['time'], text: false },
  output: { parents: ['call'], attributes: ['time'], text: false },
  parameter: { parents: ['input', 'output'], attributes: ['name'], text: true },
  buffer: { parents: ['input', 'output'], attributes: ['name'], text: true },
});
const XML_NAME = /[A-Za-z_][-\w.]*/y;
// S of XML 1.0 (section 2.3) is space, tab, CR and LF only, not JavaScript's \s (which takes U+00A0 and others).
const XML_ATTRIBUTE = /[ \t\r\n]+([A-Za-z_][-\w.:]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
const XML_TAG_END = /[ \t\r\n]*(\/?)>/y;
const XML_CLOSE_END = /[ \t\r\n]*>/y;
const XML_NOT_S = /[^ \t\r\n]/;
// The Char production of XML 1.0 (section 2.2): what a document and its character references may hold.
const isXmlChar = (c) => c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff);
const XML_NOT_CHAR = /[^\t\n\r\x20-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;
// Character references may have any number of leading zeros; past them, more digits than 0x10FFFF has are refused.
const XML_ENTITY = /&(?:(lt|gt|amp|quot|apos)|#0*(\d{1,7})|#x0*([0-9A-Fa-f]{1,6}));/y;
const XML_NAMED = Object.freeze({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" });
// XMLDecl of XML 1.0 (section 2.8); the converter reads UTF-8 only, so an encoding must name it.
const XML_DECLARATION = new RegExp(
  '<\\?xml[ \\t\\r\\n]+version[ \\t\\r\\n]*=[ \\t\\r\\n]*(?:"1\\.[0-9]+"|\'1\\.[0-9]+\')' +
    '(?:[ \\t\\r\\n]+encoding[ \\t\\r\\n]*=[ \\t\\r\\n]*(?:"([A-Za-z][-\\w.]*)"|\'([A-Za-z][-\\w.]*)\'))?' +
    '(?:[ \\t\\r\\n]+standalone[ \\t\\r\\n]*=[ \\t\\r\\n]*(?:"(?:yes|no)"|\'(?:yes|no)\'))?[ \\t\\r\\n]*\\?>',
  'y',
);

const HEX = /^0x([0-9A-Fa-f]{1,16})$/;
const DECIMAL = /^-?\d{1,19}$/;

/** A process or thread ID, hexadecimal `0x...` or decimal, as a Number; null when it is neither or too large. */
function parseId(text) {
  const value = HEX.test(text) ? BigInt(text) : DECIMAL.test(text) ? BigInt(text) : null;
  return value !== null && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

/** A VISA status code: hexadecimal is a ViStatus bit pattern, read as a signed 32-bit integer; decimal as written. */
function parseStatusCode(text) {
  if (/^0x[0-9A-Fa-f]{1,8}$/.test(text)) return Number.parseInt(text.slice(2), 16) | 0;
  if (/^-?\d{1,10}$/.test(text)) {
    const value = Number(text);
    if (value >= -(2 ** 31) && value < 2 ** 32) return value >= 2 ** 31 ? value | 0 : value;
  }
  return null;
}

/**
 * Parse NI I/O Trace's XML export. Returns its calls in file order, each { timeOfDayNs, time, endTimeOfDayNs, endTime,
 * durationS, statusCode, processId, threadId, call, type, statusName }; the end is the output time. The Call text is the description and the input parameters' values;
 * buffers are left out, as they may hold instrument data. A DTD, an unknown element, text where no text belongs or a
 * missing attribute is refused (ADR-0014, decision 4), and so is what XML 1.0 does not allow: a character outside
 * its Char production, a literal `]]>` outside CDATA, a comment holding `--` or ending in `-`, and an XML declaration
 * that is not at the start of the file, does not match its grammar or names an encoding other than UTF-8; outside the
 * root element only S may stand, and no CDATA section. Line ends and attribute values are normalised as XML 1.0 does.
 * Times have a period or, as a decimal-comma regional format writes them, a comma before their fraction; one export
 * uses one of them. Each file is checked against its own first fractional time as it is read, and only then is its
 * separator compared with the one `family` (one object shared by the files of a split set) carries from the set's
 * earlier files, so a file that mixes them is its own bad export and a set whose files differ is refused (ADR-0014).
 */
export function parseIoTraceXml(source, file, { family = {} } = {}) {
  // End-of-line handling (XML 1.0 section 2.11): CRLF and a lone CR become LF, in CDATA too; &#13; stays a CR.
  const text = normaliseLineEnds(source);
  let i = 0;
  const lineAt = (position) => {
    let line = 1;
    for (let p = text.indexOf('\n'); p !== -1 && p < position; p = text.indexOf('\n', p + 1)) line += 1;
    return line;
  };
  const fail = (message, position = i) => refuse('bad-export', `${file} line ${lineAt(position)}: ${message} (ADR-0014)`);
  const mixedTime = ({ separator, time, k }) => `call ${k} has the time ${quotedField(time)} with ${separatorName(separator)} before its fraction, but`;
  const earlierTime = ({ separator, time, k, line }) => `call ${k} at line ${line} has ${quotedField(time)} with ${separatorName(separator)}`;
  let documentFirst;
  const checkSeparator = ({ separator }, time, k, position) => {
    if (separator === null) return;
    if (documentFirst === undefined) {
      documentFirst = { separator, file, k, time, line: lineAt(position) };
      return;
    }
    if (documentFirst.separator === separator) return;
    fail(`${mixedTime({ separator, time, k })} ${earlierTime(documentFirst)}; one NI I/O Trace XML export uses one decimal separator`, position);
  };
  const notChar = XML_NOT_CHAR.exec(text);
  if (notChar !== null) fail(`a character U+${notChar[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')} that XML 1.0 does not allow`, notChar.index);
  // Decode references into pieces joined in blocks (appending one piece at a time builds a long chain of strings, and
  // one array of every piece is large too); with `keep` false the references are only checked, for discarded text.
  const unescape = (raw, position, keep = true) => {
    if (raw.includes(']]>')) fail('a literal ]]> outside a CDATA section', position + raw.indexOf(']]>'));
    if (!raw.includes('&')) return keep ? raw : '';
    const blocks = [];
    const pieces = [];
    const add = (piece) => {
      if (!keep || piece === '') return;
      pieces.push(piece);
      if (pieces.length === JOIN_BLOCK) {
        blocks.push(pieces.join(''));
        pieces.length = 0;
      }
    };
    let from = 0;
    for (;;) {
      const amp = raw.indexOf('&', from);
      if (amp === -1) {
        add(raw.slice(from));
        blocks.push(pieces.join(''));
        return blocks.join('');
      }
      add(raw.slice(from, amp));
      XML_ENTITY.lastIndex = amp;
      const m = XML_ENTITY.exec(raw);
      const code = m === null || m[1] ? null : Number.parseInt(m[2] ?? m[3], m[2] ? 10 : 16);
      if (m === null || (code !== null && !isXmlChar(code))) fail(`an entity the converter does not know, or a reference to a character XML 1.0 does not allow, at ${JSON.stringify(raw.slice(amp, amp + 12))}`, position + amp);
      add(m[1] ? XML_NAMED[m[1]] : String.fromCodePoint(code));
      from = XML_ENTITY.lastIndex;
    }
  };
  const stack = [];
  const calls = [];
  let rootSeen = false;

  // Input parameter values are accumulated in bounded blocks; a status's, buffer's or output parameter's text is
  // checked and discarded, and buffers and output parameters are not retained.
  const discardsText = (top) => top !== undefined && XML_ELEMENTS[top.name].text && !top.keepsText;
  const addText = (value, position) => {
    const top = stack[stack.length - 1];
    if (top !== undefined && XML_ELEMENTS[top.name].text) {
      // A CDATA section or comment ends a run of text, so the runs are joined in blocks too.
      if (!discardsText(top) && value !== '') {
        top.texts.push(value);
        if (top.texts.length === JOIN_BLOCK) {
          top.blocks.push(top.texts.join(''));
          top.texts.length = 0;
        }
      }
    } else if (XML_NOT_S.test(value)) fail(top === undefined ? 'text outside <iotracelog>' : `text in <${top.name}>`, position);
  };
  const open = (name, attributes, position) => {
    const rule = Object.hasOwn(XML_ELEMENTS, name) ? XML_ELEMENTS[name] : null;
    if (rule === null) fail(`an element <${name}> that the converter does not know; it reads the elements of the operator's exports only`, position);
    const parent = stack.length > 0 ? stack[stack.length - 1].name : null;
    if (parent === null && rootSeen) fail(`a second root element <${name}>`, position);
    if (!rule.parents.includes(parent)) fail(`<${name}> ${parent === null ? 'as the root element' : `inside <${parent}>`}`, position);
    if (parent === 'call' && stack[stack.length - 1].children.some((child) => child.name === name)) {
      fail(`call ${calls.length} has 2 <${name}> elements; it needs one`, position);
    }
    for (const attribute of rule.attributes) if (!Object.hasOwn(attributes, attribute)) fail(`<${name}> without its ${attribute} attribute`, position);
    if (name === 'iotracelog') rootSeen = true;
    const keepsText = name === 'parameter' && parent === 'input';
    const kept = keepsText || (name !== 'buffer' && name !== 'parameter');
    const element = { name, attributes, blocks: [], texts: [], children: [], position, keepsText, kept };
    if (name === 'input') {
      element.parameterBlocks = [];
      element.parameterParts = [];
      element.parameterCount = 0;
    }
    stack.push(element);
  };
  const close = (name, position) => {
    const top = stack.pop();
    if (top === undefined || top.name !== name) fail(`</${name}> does not close ${top === undefined ? 'an element' : `<${top.name}>`}`, position);
    top.blocks.push(top.texts.join(''));
    top.text = top.blocks.join('');
    if (name === 'input') {
      if (top.parameterParts.length > 0) top.parameterBlocks.push(top.parameterParts.join(''));
      top.parameters = top.parameterBlocks.join('');
    }
    if (name === 'call') calls.push(xmlCall(top, calls.length, fail, checkSeparator));
    else if (top.keepsText) {
      const input = stack[stack.length - 1];
      input.parameterParts.push(`${input.parameterCount === 0 ? '' : ', '}${top.text}`);
      if (input.parameterParts.length === JOIN_BLOCK) {
        input.parameterBlocks.push(input.parameterParts.join(''));
        input.parameterParts.length = 0;
      }
      input.parameterCount += 1;
    }
    else if (top.kept && name !== 'iotracelog') stack[stack.length - 1].children.push(top);
  };

  while (i < text.length) {
    const lt = text.indexOf('<', i);
    const end = lt === -1 ? text.length : lt;
    if (end > i) {
      // Outside the root only S may stand, before any reference is decoded: &#32; there is not white space.
      if (stack.length === 0 && XML_NOT_S.test(text.slice(i, end))) fail('text outside <iotracelog>', i + text.slice(i, end).search(XML_NOT_S));
      addText(unescape(text.slice(i, end), i, !discardsText(stack[stack.length - 1])), i);
      i = end;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const closeAt = text.indexOf('-->', i + 4);
      if (closeAt === -1) fail('a comment that does not end');
      const body = text.slice(i + 4, closeAt);
      if (body.includes('--') || body.endsWith('-')) fail('a comment holding -- or ending in -, which XML 1.0 does not allow');
      i = closeAt + 3;
    } else if (text.startsWith('<![CDATA[', i)) {
      const closeAt = text.indexOf(']]>', i + 9);
      if (closeAt === -1) fail('a CDATA section that does not end');
      if (stack.length === 0) fail('a CDATA section outside <iotracelog>');
      addText(text.slice(i + 9, closeAt), i);
      i = closeAt + 3;
    } else if (text.startsWith('<?', i)) {
      if (i !== 0 || !/^<\?xml(?![-\w.:])/.test(text)) fail('a processing instruction other than the XML declaration at the start of the file');
      XML_DECLARATION.lastIndex = 0;
      const declaration = XML_DECLARATION.exec(text);
      if (declaration === null) fail('a malformed XML declaration');
      const encoding = declaration[1] ?? declaration[2];
      if (encoding !== undefined && encoding.toLowerCase() !== 'utf-8') fail(`an XML declaration naming the encoding ${encoding}; the converter reads UTF-8 only`);
      i = XML_DECLARATION.lastIndex;
    } else if (text.startsWith('<!', i)) {
      fail('a DOCTYPE or other declaration; the converter reads no DTD and no entity declarations');
    } else if (text.startsWith('</', i)) {
      XML_NAME.lastIndex = i + 2;
      const name = XML_NAME.exec(text)?.[0];
      XML_CLOSE_END.lastIndex = XML_NAME.lastIndex;
      if (name === undefined || XML_CLOSE_END.exec(text) === null) fail('a malformed end tag');
      const position = i;
      i = XML_CLOSE_END.lastIndex;
      close(name, position);
    } else {
      XML_NAME.lastIndex = i + 1;
      const name = XML_NAME.exec(text)?.[0];
      if (name === undefined) fail('a malformed tag');
      let p = XML_NAME.lastIndex;
      const attributes = Object.create(null);
      for (;;) {
        XML_ATTRIBUTE.lastIndex = p;
        const a = XML_ATTRIBUTE.exec(text);
        if (a === null) break;
        if (Object.hasOwn(attributes, a[1])) fail(`<${name}> with two ${a[1]} attributes`);
        // Attribute-value normalisation (XML 1.0 section 3.3.3): a literal tab or line end is a space; a reference is kept.
        attributes[a[1]] = unescape(normaliseAttributeWhitespace(a[2] ?? a[3]), XML_ATTRIBUTE.lastIndex - 1 - (a[2] ?? a[3]).length);
        p = XML_ATTRIBUTE.lastIndex;
      }
      XML_TAG_END.lastIndex = p;
      const tagEnd = XML_TAG_END.exec(text);
      if (tagEnd === null) fail(`a malformed <${name}> tag`);
      const position = i;
      i = XML_TAG_END.lastIndex;
      open(name, attributes, position);
      if (tagEnd[1] === '/') close(name, position);
    }
  }
  if (stack.length > 0) fail(`<${stack[stack.length - 1].name}> does not end`, stack[stack.length - 1].position);
  if (!rootSeen) fail('no <iotracelog> element');
  const setFirst = family.firstSeparator;
  if (documentFirst !== undefined) {
    if (setFirst === undefined) family.firstSeparator = documentFirst;
    else if (setFirst.separator !== documentFirst.separator) {
      refuse('split-traces', `${file} line ${documentFirst.line}: ${mixedTime(documentFirst)} ${setFirst.file} ${earlierTime(setFirst)}; the files of one NI I/O Trace XML split set come from one writer and use one decimal separator (ADR-0014)`);
    }
  }
  return calls;
}

function xmlCall(element, k, fail, checkSeparator) {
  const one = (name) => {
    const found = element.children.filter((c) => c.name === name);
    if (found.length !== 1) fail(`call ${k} has ${found.length} <${name}> elements; it needs one`, element.position);
    return found[0];
  };
  const status = one('status');
  const input = one('input');
  const output = one('output');
  const start = parseIoTraceXmlTime(input.attributes.time);
  const end = parseIoTraceXmlTime(output.attributes.time);
  if (start === null || end === null) fail(`call ${k} has a time that is not a time of day hh:mm:ss.ffff or hh:mm:ss,ffff`, element.position);
  checkSeparator(start, input.attributes.time, k, input.position);
  checkSeparator(end, output.attributes.time, k, output.position);
  const { type, description, process, thread } = element.attributes;
  const processId = parseId(process);
  const threadId = parseId(thread);
  if (processId === null || threadId === null) fail(`call ${k} has a process or thread that is not a number`, element.position);
  const statusCode = parseStatusCode(status.attributes.code);
  if (statusCode === null) fail(`call ${k} has the status code ${quotedField(status.attributes.code)}, not a 32-bit number`, element.position);
  return {
    timeOfDayNs: start.ns,
    time: input.attributes.time,
    endTimeOfDayNs: end.ns,
    endTime: output.attributes.time,
    durationS: Number(mod(end.ns - start.ns, DAY_NS)) / 1e9,
    statusCode,
    processId,
    threadId,
    call: `${description} (${input.parameters})`,
    type,
    statusName: status.attributes.name,
  };
}

// ---- NI I/O Trace's CSV export ----

/** Pieces joined at a time, so a long decoded text is not built one piece at a time. */
const JOIN_BLOCK = 1 << 12;

/**
 * The text with each CRLF and lone CR as LF, replaced in blocks that do not split a CRLF: one replace over a long text
 * of many line ends builds a long chain of strings.
 */
function normaliseLineEnds(source) {
  if (!source.includes('\r')) return source;
  const blocks = [];
  for (let a = 0; a < source.length;) {
    let b = Math.min(source.length, a + (JOIN_BLOCK << 4));
    if (source[b - 1] === '\r' && source[b] === '\n') b += 1;
    blocks.push(source.slice(a, b).split(/\r\n?/).join('\n'));
    a = b;
  }
  return blocks.join('');
}

function normaliseAttributeWhitespace(source) {
  if (!/[\t\n]/.test(source)) return source;
  // Coalesce long whitespace-only runs and join in a balanced tree to avoid a second full-size copy.
  let blocks = [];
  let spaces = 0;
  for (let a = 0; a < source.length;) {
    const b = Math.min(source.length, a + (JOIN_BLOCK << 4));
    const block = source.slice(a, b);
    if (/^[\t\n]+$/.test(block)) {
      spaces += block.length;
    } else {
      if (spaces > 0) {
        blocks.push(' '.repeat(spaces));
        spaces = 0;
      }
      blocks.push(block.replace(/[\t\n]/g, ' '));
    }
    a = b;
  }
  if (spaces > 0) blocks.push(' '.repeat(spaces));
  while (blocks.length > 1) {
    const joined = [];
    for (let i = 0; i < blocks.length; i += 2) {
      joined.push(i + 1 < blocks.length ? blocks[i] + blocks[i + 1] : blocks[i]);
    }
    blocks = joined;
  }
  return blocks[0];
}

/**
 * A quoted CSV field's text between start and end, with each "" as ". Decoded in blocks that do not split a "", since
 * one replace over a long field builds a long chain of strings (and splitting it whole, a long array).
 */
function unquoteCsv(text, start, end) {
  const blocks = [];
  for (let a = start; a < end;) {
    let b = Math.min(end, a + (JOIN_BLOCK << 4));
    // A run of quotes in the field starts at a or after another character, and holds whole "" pairs from its start.
    let run = b;
    while (run > a && text[run - 1] === '"') run -= 1;
    if ((b - run) % 2 === 1) b += 1;
    blocks.push(text.slice(a, b).split('""').join('"'));
    a = b;
  }
  return blocks.join('');
}

/**
 * The records of a CSV text, yielded one at a time as { fields, line }: fields split on commas, a quoted field may
 * hold "" and line ends. A generator, so the caller can refuse a record before the rest are read. A record with more
 * than `maxFields` fields is refused as soon as its next comma is found, so the fields of one record stay bounded.
 */
function* csvRecords(text, file, { maxFields, layout }) {
  let i = 0;
  let line = 1;
  let k = 0;
  const fail = (message) => refuse('bad-export', `${file} line ${line}: ${message} (ADR-0014)`);
  for (; i < text.length; k += 1) {
    const fields = [];
    const startLine = line;
    for (;;) {
      if (text[i] === '"') {
        // Find the closing quote (one not doubled), then decode the field once.
        let from = i + 1;
        let quote;
        for (;;) {
          quote = text.indexOf('"', from);
          if (quote === -1) fail('a quoted field that does not end');
          if (text[quote + 1] !== '"') break;
          from = quote + 2;
        }
        const value = unquoteCsv(text, i + 1, quote);
        i = quote + 1;
        for (let p = value.indexOf('\n'); p !== -1; p = value.indexOf('\n', p + 1)) line += 1;
        fields.push(value);
      } else {
        let j = i;
        while (j < text.length && text[j] !== ',' && text[j] !== '\n' && text[j] !== '\r') j += 1;
        const value = text.slice(i, j);
        if (value.includes('"')) fail('a quote inside an unquoted field');
        fields.push(value);
        i = j;
      }
      if (text[i] === ',') {
        if (fields.length >= maxFields) refuse('bad-export', `${file} line ${startLine}: call ${k} has more than ${maxFields} fields; ${layout} (ADR-0014)`);
        i += 1;
      } else if (text[i] === '\r' && text[i + 1] === '\n') {
        i += 2;
        line += 1;
        break;
      } else if (text[i] === '\n') {
        i += 1;
        line += 1;
        break;
      } else if (i >= text.length) {
        break;
      } else {
        fail('text after a quoted field');
      }
    }
    yield { fields, line: startLine };
  }
}

const CSV_IDS = /^Process ID:\s*(\S+)\s+Thread ID:\s*(\S+)\s*$/;
const CSV_TIMES = /^Start Time:\s*(\S+)\s+Call Duration\s*(\S+)\s*$/;
// The status code cannot hold white space or '(', so the pattern cannot backtrack quadratically.
const CSV_STATUS = /^Status:\s*([^\s(]+)(?:\s*\((.*)\))?\s*$/;

const CSV_LAYOUT = 'the export has the call, its IDs, its times and its status';
// The four fields and the empty one after the trailing comma.
const CSV_MAX_FIELDS = 5;

/**
 * Parse NI I/O Trace's CSV export: no header, one call per record with its call text, its process and thread IDs,
 * its start time and duration, and its status. It has no call type, so Type is empty (ADR-0014: fewer fields).
 */
export function parseIoTraceCsv(text, file) {
  const calls = [];
  for (const { fields, line } of csvRecords(text, file, { maxFields: CSV_MAX_FIELDS, layout: CSV_LAYOUT })) {
    const k = calls.length;
    const fail = (message) => refuse('bad-export', `${file} line ${line}: call ${k} ${message} (ADR-0014)`);
    const [call, ids, times, status, ...rest] = fields;
    if (fields.length < 4 || rest.some((f) => f !== '')) fail(`has ${fields.length} fields; ${CSV_LAYOUT}`);
    const idMatch = CSV_IDS.exec(ids);
    const timeMatch = CSV_TIMES.exec(times);
    const statusMatch = CSV_STATUS.exec(status);
    if (idMatch === null || timeMatch === null || statusMatch === null) fail('is not in the layout Process ID / Thread ID, Start Time / Call Duration, Status');
    const processId = parseId(idMatch[1]);
    const threadId = parseId(idMatch[2]);
    if (processId === null || threadId === null) fail('has a process or thread that is not a number');
    const start = parseTimeOfDay(timeMatch[1]);
    const duration = parseTimeOfDay(timeMatch[2]);
    if (start === null || duration === null) fail('has a start time or duration that is not hh:mm:ss.ffff');
    const statusCode = parseStatusCode(statusMatch[1]);
    if (statusCode === null) fail(`has the status ${quotedField(statusMatch[1])}, not a 32-bit number`);
    calls.push({
      timeOfDayNs: start,
      time: timeMatch[1],
      endTimeOfDayNs: mod(start + duration, DAY_NS),
      endTime: `${timeMatch[1]} + ${timeMatch[2]}`,
      durationS: Number(duration) / 1e9,
      statusCode,
      processId,
      threadId,
      call,
      type: '',
      statusName: statusMatch[2] ?? '',
    });
  }
  return calls;
}

/**
 * Date the calls' local times of day (ADR-0005, decision 4 and amendment 1, item 6). The calls are in chronological
 * order, so the span is measured on their times of day as recorded. A start up to 1 s (OUT_OF_ORDER_TOLERANCE_NS)
 * before the latest start before it is a call out of order. A start more than 12 hours before it has crossed midnight
 * and is a day later. A start between the two is refused: with only times of day it is either out of order or more
 * than 12 hours later. Each end follows its start, wrapping midnight. Calls whose starts and ends span more than 12
 * hours are refused. Only then does the first start take the date that puts it within 12 hours of T0 in local time; the
 * others keep their distance from it. All become UTC with `offsetMinutes`.
 * Returns the calls with epochUs (BigInt Unix microseconds, rounded down) and epochNs (the exact BigInt Unix ns) in
 * place of timeOfDayNs and the end.
 */
export function dateTimesOfDay(calls, { t0Ns, offsetMinutes, file }) {
  const offsetNs = BigInt(offsetMinutes) * NS_PER_MIN;
  const t0Local = t0Ns + offsetNs;
  const t0TimeOfDay = mod(t0Local, DAY_NS);
  // Each start and end as local ns from the first call's midnight, midnight crossings unwrapped. Steps back are measured
  // from the latest start so far, so small reorderings cannot add up to more than the tolerance.
  let latest = null;
  let first = null;
  let last = null;
  const unwrapped = calls.map((call, k) => {
    let start = latest === null ? call.timeOfDayNs : latest.local - mod(latest.local, DAY_NS) + call.timeOfDayNs;
    if (latest !== null) {
      // More than 12 hours ahead on the latest start's day is the day before: a step back across midnight.
      if (start - latest.local > HALF_DAY_NS) start -= DAY_NS;
      const back = latest.local - start;
      if (back > OUT_OF_ORDER_TOLERANCE_NS && back <= HALF_DAY_NS) {
        refuse(
          'time-span',
          `${file}: call ${k} at ${call.time} is ${Number(back) / 1e9} s before call ${latest.k} at ${latest.time}, so their order is ambiguous: ` +
            `it is either out of order by more than ${Number(OUT_OF_ORDER_TOLERANCE_NS) / 1e9} s or ${Number(DAY_NS - back) / 1e9} s later, across midnight (ADR-0005)`,
        );
      }
      if (back > HALF_DAY_NS) start += DAY_NS;
    }
    if (latest === null || start > latest.local) latest = { local: start, k, time: call.time };
    let end;
    let endTime = call.endTime ?? call.time;
    if (call.endTimeOfDayNs === undefined) {
      if (!Number.isFinite(call.durationS) || call.durationS < 0) {
        refuse('bad-export', `${file}: call ${k} has a duration that is not a finite nonnegative number (ADR-0005)`);
      }
      if (call.durationS > Number(HALF_DAY_NS / NS_PER_S)) {
        refuse('time-span', `${file}: call ${k} lasts more than 12 hours, so its dates would be ambiguous (ADR-0005)`);
      }
      end = start + BigInt(Math.round(call.durationS * Number(NS_PER_S)));
      endTime = `${call.time} + ${call.durationS} s`;
    } else {
      end = start + mod(call.endTimeOfDayNs - call.timeOfDayNs, DAY_NS);
    }
    if (first === null || start < first.local) first = { local: start, time: call.time };
    if (last === null || end > last.local) last = { local: end, time: endTime };
    return start;
  });
  if (first !== null && last.local - first.local > HALF_DAY_NS) {
    refuse('time-span', `${file}: its times span more than 12 hours (from ${first.time} to ${last.time} in the order recorded), so their dates would be ambiguous (ADR-0005)`);
  }
  const shift = calls.length === 0 ? 0n : t0Local + wrapHalfDay(calls[0].timeOfDayNs - t0TimeOfDay) - unwrapped[0];
  return calls.map(({ timeOfDayNs, endTimeOfDayNs, endTime, ...call }, k) => {
    const utcNs = unwrapped[k] + shift - offsetNs;
    return { ...call, epochUs: (utcNs - mod(utcNs, 1000n)) / 1000n, epochNs: utcNs };
  });
}

function orderedIoTraceXmlFiles(nitracesDir, nitraceFiles) {
  const xmlFiles = nitraceFiles.filter((name) => /\.xml$/i.test(name));
  if (xmlFiles.length === 0) return [];
  const parsed = xmlFiles.map((name) => {
    const match = /^(.*?)(?:\.(\d{6}))?\.xml$/i.exec(name);
    return { name, base: match?.[1] ?? name, part: match?.[2] === undefined ? null : Number(match[2]) };
  });
  if (parsed.length === 1 && parsed[0].part === null) return [parsed[0].name];
  const bases = parsed.filter((file) => file.part === null);
  if (bases.length !== 1) {
    refuse('split-traces', `${nitracesDir} must hold one base NI I/O Trace XML file before numbered split parts (ADR-0014)`);
  }
  const base = bases[0].base.toLowerCase();
  const parts = parsed.filter((file) => file.part !== null);
  if (parts.length === 0 || parts.some((file) => file.base.toLowerCase() !== base || !Number.isSafeInteger(file.part) || file.part < 1)) {
    refuse('split-traces', `${nitracesDir} holds NI I/O Trace XML files that do not belong to one numbered split set (ADR-0014)`);
  }
  parts.sort((a, b) => a.part - b.part);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].part !== i + 1) {
      const expected = String(i + 1).padStart(6, '0');
      refuse('split-traces', `${nitracesDir} is missing part ${expected} of the NI I/O Trace XML split set (ADR-0014)`);
    }
  }
  return [bases[0].name, ...parts.map((file) => file.name)];
}

/**
 * The default NI I/O Trace source: one XML export or its base file followed by contiguous numbered XML parts, else
 * the `.csv` export (ADR-0014). Parts are independent XML documents and calls remain in file and record order; the
 * parts share one decimal separator before their times' fractions, as they come from one writer.
 * The combined XML input is bounded by `maxBytes`; calls carry local times of day for the converter to date. The
 * source declares that bound as `readLimits` ({ xml, csv }), so the converter's source digest reads no further
 * (ADR-0023 decision 1); a `maxBytes` that is not a nonnegative whole number of bytes (a safe integer) is refused here.
 */
export function ioTraceExportSource({ maxBytes = TEXT_EXPORT_MAX_MIB * 1024 * 1024, fs } = {}) {
  wholeBytes(maxBytes, 'maxBytes');
  const source = async ({ nitracesDir, nitraceFiles }) => {
    const xmlFiles = orderedIoTraceXmlFiles(nitracesDir, nitraceFiles);
    if (xmlFiles.length > 0) {
      let totalBytes = 0;
      const sizes = [];
      for (const name of xmlFiles) {
        const info = await (fs?.stat ?? stat)(join(nitracesDir, name));
        sizes.push(info.size);
        totalBytes += info.size;
        if (totalBytes > maxBytes) {
          throw new ConvertRefusal('limit-input', `${xmlFiles.join(', ')}: the combined NI I/O Trace XML exports are ${totalBytes} bytes; the converter reads at most ${maxBytes} bytes`);
        }
      }
      const calls = [];
      const family = {};
      for (let i = 0; i < xmlFiles.length; i += 1) {
        const name = xmlFiles[i];
        const text = await readTextExport(join(nitracesDir, name), { maxBytes: sizes[i], fs });
        for (const call of parseIoTraceXml(text, name, { family })) calls.push(call);
      }
      return { calls, file: xmlFiles.join(', '), files: xmlFiles, format: 'xml', timesOfDay: true };
    }
    const name = nitraceFiles.find((candidate) => /\.csv$/i.test(candidate));
    if (name === undefined) return null;
    const text = await readTextExport(join(nitracesDir, name), { windows1252: true, maxBytes, fs });
    return { calls: parseIoTraceCsv(text, name), file: name, format: 'csv', timesOfDay: true };
  };
  source.readLimits = Object.freeze({ xml: maxBytes, csv: maxBytes });
  return source;
}

/**
 * Read and parse the DETT text export `name` in `nitracesDir`: at most `maxBytes` (default the text-export limit) and
 * `maxRows` rows (default all), each checked as readTextExport and parseDettText check them before the file is stat'ed.
 */
export async function readDettText(nitracesDir, name, { maxBytes, maxRows } = {}) {
  if (maxBytes !== undefined) wholeBytes(maxBytes, 'maxBytes');
  rowLimit(maxRows);
  return parseDettText(await readTextExport(join(nitracesDir, name), { windows1252: true, maxBytes }), name, { maxRows });
}
