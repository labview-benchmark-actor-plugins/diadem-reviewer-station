export const renderer = {
  image: 'mcr.microsoft.com/playwright@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d',
  browser: 'Chrome for Testing 145.0.7632.6',
  executable: '/ms-playwright/chromium-1208/chrome-linux64/chrome',
  browserSha256: '481fea1516a1f2b76454664272f12cd9dd1f20117b21e1f1498e08bc7f872c00',
  fontsSha256: '771a7df8dcafcbfbc65a04383b6f69ed10cfc6bca063bbf900058ccaa6517c5e',
};

export function validatePixelReference(reference, textHash) {
  if (!reference || reference.textSha256 !== textHash || reference.format !== 'rgba8-sha256'
      || !Number.isSafeInteger(reference.width) || reference.width < 1
      || !Number.isSafeInteger(reference.height) || reference.height < 1
      || !/^[0-9a-f]{64}$/.test(reference.sha256)
      || JSON.stringify(reference.renderer) !== JSON.stringify(renderer)) {
    throw new Error('invalid or incompatible W1 pixel digest');
  }
}
