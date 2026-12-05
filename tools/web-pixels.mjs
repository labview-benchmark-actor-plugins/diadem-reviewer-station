import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { renderer } from './web-pixel-reference.mjs';

export function pixelDigest(path) {
  const image = PNG.sync.read(readFileSync(path));
  return {
    format: 'rgba8-sha256',
    width: image.width,
    height: image.height,
    sha256: createHash('sha256').update(image.data).digest('hex'),
    renderer,
  };
}
