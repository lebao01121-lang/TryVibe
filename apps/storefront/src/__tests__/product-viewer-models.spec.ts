import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { PHOTO_MODEL_SLUGS, resolveProductViewerModelUrl } from '../lib/media-url';

const MODELS_DIR = join(__dirname, '../../public/models/products');
const bakedUrl = (slug: string) => `/storage/atelier-public/models3d/products/${slug}.glb`;

describe('product page 3D viewer models', () => {
  it('lists exactly the photo-based files that ship with the storefront', () => {
    const files = readdirSync(MODELS_DIR).sort();
    assert.deepEqual(files, [...PHOTO_MODEL_SLUGS].map((slug) => `${slug}.glb`).sort());
    for (const file of files) {
      const bytes = readFileSync(join(MODELS_DIR, file));
      assert.equal(bytes.subarray(0, 4).toString('latin1'), 'glTF', file);
      assert.ok(bytes.length < 300_000, `${file} is ${bytes.length} bytes`);
    }
  });

  it('replaces only the baked default and respects a model changed or removed by an admin', () => {
    const [slug] = PHOTO_MODEL_SLUGS;
    assert.equal(resolveProductViewerModelUrl(bakedUrl(slug!)), `/models/products/${slug}.glb`);
    for (const kept of [
      null,
      bakedUrl('ao-so-mi-nam-oxford'),
      `/storage/atelier-public/models3d/asset-1/${slug}.glb`,
    ]) {
      assert.equal(resolveProductViewerModelUrl(kept), kept);
    }
  });
});
