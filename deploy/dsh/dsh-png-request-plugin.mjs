/**
 * Compatibility for model-serving endpoints that reject WebP image requests.
 * dsh encodes alpha-channel request images as WebP, even for PNG sources.
 * Install as a separate Cordis plugin with `inject: attachments`; original
 * attachments and upstream packages are never rewritten. Enable only on hosts
 * using such an endpoint. Remove once the serving endpoint accepts WebP.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const name = 'cowork-png-request';
export const inject = ['attachments'];

export async function pngRequestImage(image, sharp) {
  if (image.mediaType !== 'image/webp') return image;
  const data = await sharp(image.data).png().toBuffer();
  return {
    ...image,
    data,
    bytes: data.length,
    mediaType: 'image/png',
    variantId: 'sha256:' + createHash('sha256').update('cowork-png-request-v1\0')
      .update(image.variantId).update('\0').update(data).digest('hex'),
  };
}

export function apply(ctx) {
  // Resolve dsh's existing native dependency; do not install a second sharp.
  const require = createRequire(join(process.env.DSH_PREFIX || join(homedir(), '.local/share/dsh'), 'package.json'));
  const sharp = require('sharp');
  const store = ctx.attachments;
  const original = store.readImageRequest;
  async function readImageRequest(...args) {
    const image = await original.apply(this, args);
    args[2]?.throwIfAborted();
    const result = await pngRequestImage(image, sharp);
    args[2]?.throwIfAborted();
    return result;
  }
  store.readImageRequest = readImageRequest;
  ctx.on('dispose', () => {
    if (store.readImageRequest === readImageRequest) store.readImageRequest = original;
  });
}
