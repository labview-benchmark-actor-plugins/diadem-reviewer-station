#!/usr/bin/env node
import { lbaZoneOfFiles } from '../src/convert.mjs';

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
  // file's own name is no NITraces folder. One decision for them all (lbaZoneOfFiles), so the folders they share are
  // observed once, and each run of this helper (each recheck) observes afresh (#109).
  // 0: every path allowed; 3: DRS observed that LBA owns a folder on a path, or that a path is in the target of a
  // NITraces link; 4: DRS could not inspect a folder or link on a path (list it, look inside it for a marker, or resolve
  // it: any error other than not found, such as EACCES, EPERM, EIO, ESTALE or a link cycle), so it cannot verify that
  // LBA owns none of it (#109). Both refuse; an observed owner wins over a path DRS could not verify.
  const [folder, ...files] = process.argv.slice(2).map(decodePath);
  const zone = await lbaZoneOfFiles(folder, files);
  if (zone !== null) process.stderr.write(`${zone.reason}\n`);
  process.exitCode = zone === null ? 0 : zone.unverified ? 4 : 3;
}
