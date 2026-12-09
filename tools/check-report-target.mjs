#!/usr/bin/env node
import { lbaZone } from '../src/convert.mjs';

function decodePath(value) {
  if (!/^(?:[0-9a-f]{4})+$/i.test(value)) throw new TypeError('report path must be UTF-16 hexadecimal');
  let path = '';
  for (let i = 0; i < value.length; i += 4) path += String.fromCharCode(Number.parseInt(value.slice(i, i + 4), 16));
  return path;
}

if (process.argv.length !== 3) {
  process.stderr.write('Supply one UTF-16 hexadecimal report path.\n');
  process.exitCode = 2;
} else {
  // 0: allowed; 3: DRS observed that LBA owns a folder on the path; 4: DRS could not list or look inside a folder on the
  // path, or resolve a link on it, so it cannot verify that LBA owns none of it (#109). Both refuse the path.
  const zone = await lbaZone(decodePath(process.argv[2]));
  if (zone !== null) process.stderr.write(`${zone.reason}\n`);
  process.exitCode = zone === null ? 0 : zone.unverified ? 4 : 3;
}
