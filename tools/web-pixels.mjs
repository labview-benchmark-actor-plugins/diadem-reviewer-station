import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';

export const renderer = {
  image: 'mcr.microsoft.com/playwright@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d',
  browser: 'Chrome for Testing 145.0.7632.6',
  browserSha256: '481fea1516a1f2b76454664272f12cd9dd1f20117b21e1f1498e08bc7f872c00',
  fontsSha256: '771a7df8dcafcbfbc65a04383b6f69ed10cfc6bca063bbf900058ccaa6517c5e',
};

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
