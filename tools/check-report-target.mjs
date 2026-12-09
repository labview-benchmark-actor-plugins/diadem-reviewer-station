#!/usr/bin/env node
import { lbaZone, lbaZoneOfFile } from '../src/convert.mjs';

function decodePath(value) {
  if (!/^(?:[0-9a-f]{4})+$/i.test(value)) throw new TypeError('report path must be UTF-16 hexadecimal');
  let path = '';
  for (let i = 0; i < value.length; i += 4) path += String.fromCharCode(Number.parseInt(value.slice(i, i + 4), 16));
  return path;
}

if (process.argv.length < 3) {
  process.stderr.write('Supply one or more UTF-16 hexadecimal report paths.\n');
  process.exitCode = 2;
} else {
  // The reports folder, then the report's files in it, so a NITraces link that leads to a file is refused too, while a
  // file's own name is no NITraces folder (lbaZoneOfFile, #109).
  // 0: every path allowed; 3: DRS observed that LBA owns a folder on a path, or that a path is in the target of a
  // NITraces link; 4: DRS could not list or look inside a folder on a path, or resolve a link on it, so it cannot verify
  // that LBA owns none of it (#109). Both refuse; an observed owner wins over a path DRS could not verify.
  const zones = [];
  for (const [i, value] of process.argv.slice(2).entries()) zones.push(await (i === 0 ? lbaZone : lbaZoneOfFile)(decodePath(value)));
  const zone = zones.find((found) => found !== null && !found.unverified) ?? zones.find((found) => found !== null) ?? null;
  if (zone !== null) process.stderr.write(`${zone.reason}\n`);
  process.exitCode = zone === null ? 0 : zone.unverified ? 4 : 3;
}
