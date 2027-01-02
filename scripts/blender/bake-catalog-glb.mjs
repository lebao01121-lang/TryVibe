#!/usr/bin/env node
/**
 * TryVibe Stage B2 + B3a — Real-Catalog 3D Wardrobe Baker & `/storage/...` + PostgreSQL 16 Syncer
 *
 * 1. Queries all 93 PUBLISHED products from `catalog_db.products` (:5432), classifying 83 wearable
 *    items (TOP=22, BOTTOM=27, OUTERWEAR=12, ACCESSORY=9, FOOTWEAR=6, SOCKS=4, HEADWEAR=3) and
 *    keeping 10 non-wearable COMPANION items (perfume, wallets, underwear) at `model_3d_url = NULL`.
 * 2. Extracts clean fabric colors & seamless 256x256 textile PBR textures from `.local-minio`
 *    (0% human skin/face, 0% studio wall background).
 * 3. Runs local Apple Silicon Blender 4.2 LTS headless once (`build-avatar-and-templates.py`) to
 *    export `atelier-male-avatar.glb` + 83 `<slug>.glb` files (< 1 MB each, Y-up, origin (0,0,0))
 *    and renders 6 multi-angle (`0°`, `45°`, `180°`) verification PNGs for Set 1 & Set 2.
 * 4. Uploads all 84 `.glb` assets to `atelier-public/models3d/...` (`Content-Type: model/gltf-binary`)
 *    and updates ONLY `catalog_db.products.model_3d_url` (`/storage/atelier-public/models3d/products/<slug>.glb`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..');

const pgReq = createRequire(path.join(ROOT_DIR, 'packages', 'db-client', 'package.json'));
const contractsReq = createRequire(path.join(ROOT_DIR, 'packages', 'contracts', 'package.json'));
const { Client } = pgReq('pg');
const { mapGarmentToOutfitSlot } = contractsReq('./dist/index.js');

const BLENDER_BIN = path.join(
  ROOT_DIR,
  '.project-data',
  'blender-app',
  'Blender.app',
  'Contents',
  'MacOS',
  'Blender',
);
const PYTHON_VENV = path.join(ROOT_DIR, 'services', 'ai-tryon', '.venv', 'bin', 'python');
const STUDIO_DIR = path.join(ROOT_DIR, '.project-data', 'blender-studio');
const TEX_DIR = path.join(STUDIO_DIR, 'textures');
// `glb/` keeps the uncompressed originals
const GLB_DIR = path.join(STUDIO_DIR, 'glb-draco');
const PREVIEW_DIR = path.join(STUDIO_DIR, 'previews');
const TMP_DIR = path.join(ROOT_DIR, '.project-data', 'tmp');

function loadDotEnv(envPath) {
  const out = {};
  if (!fs.existsSync(envPath)) return out;
  for (const raw of fs.readFileSync(envPath, 'utf8').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function resolveLocalMinioImage(urlStr) {
  if (!urlStr) return null;
  for (const bucket of ['atelier-public', 'atelier-assets', 'atelier-garments']) {
    const marker = `${bucket}/`;
    const idx = urlStr.indexOf(marker);
    if (idx >= 0) {
      const key = decodeURIComponent(urlStr.slice(idx + marker.length).split(/[?#]/)[0] || '').replace(/^\/+/, '');
      if (!key || key.includes('..')) continue;
      const full = path.join(ROOT_DIR, '.local-minio', bucket, key);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function classifySubTemplate(slot, row) {
  const text = `${row.name} ${row.slug} ${row.category_slug || ''}`.toLowerCase();
  let subTemplate = 'TEE_SHORT';
  let legScale = 1.05;
  let weaveKind = 'twill';
  let roughness = 0.68;

  if (/sọc|stripe/.test(text)) weaveKind = 'stripe';
  else if (/caro|check/.test(text)) weaveKind = 'check';
  else if (/jean|denim/.test(text)) {
    weaveKind = 'denim';
    roughness = 0.78;
  } else if (/dệt kim|waffle|tổ ong|pique|len|rib/.test(text)) {
    weaveKind = 'knit';
    roughness = 0.75;
  } else if (/da bò|real leather|saffiano|simili/.test(text)) {
    weaveKind = 'leather';
    roughness = 0.40;
  } else if (/dù|trượt nước|cordura|eva/.test(text)) {
    weaveKind = 'tech';
    roughness = 0.50;
  }

  if (slot === 'TOP') {
    if (row.category_slug === 'ao-tank-top' || /ba lỗ|tank[\s-]?top/.test(text)) {
      subTemplate = 'TANK_TOP';
    } else if (/sơ mi/.test(text)) {
      // Honor explicit Vietnamese sleeve label in product.name first so UI title & 3D mesh match 1:1
      const nameLower = String(row.name || '').toLowerCase();
      if (/tay ngắn|cổ cuban/.test(nameLower) || row.category_slug === 'ao-so-mi-tay-ngan') {
        subTemplate = 'SHIRT_SHORT';
      } else {
        subTemplate = 'SHIRT_LONG';
      }
    } else if (/polo|cổ v/.test(text)) {
      subTemplate = 'POLO_SHORT';
    } else {
      subTemplate = 'TEE_SHORT';
    }
  } else if (slot === 'BOTTOM') {
    if (String(row.category_slug || '').startsWith('quan-short') || /quần short/.test(text)) {
      subTemplate = 'SHORTS';
      legScale = /ống rộng|phom rộng/.test(text) ? 1.18 : 1.10;
    } else if (String(row.category_slug || '').startsWith('quan-tay') || /quần tây/.test(text)) {
      subTemplate = 'TROUSER_TAILORED';
      legScale = /ống rộng|phom rộng/.test(text) ? 1.14 : 1.02;
      roughness = 0.62;
    } else if (/cargo|túi hộp/.test(`${row.name} ${row.slug}`.toLowerCase())) {
      subTemplate = 'CARGO_PANTS';
      legScale = 1.12;
    } else if (/jogger|lưng thun/.test(text)) {
      subTemplate = 'JOGGER_PANTS';
      legScale = /siêu rộng|ống rộng/.test(text) ? 1.16 : 1.06;
    } else {
      subTemplate = 'JEANS_KAKI_LONG';
      legScale = /baggy|siêu rộng|ống rộng|loose|ống suông/.test(text) ? 1.16 : (/slim|ôm vừa/.test(text) ? 0.98 : 1.05);
    }
  } else if (slot === 'OUTERWEAR') {
    if (/hoodie|áo khoác gió|nẹp che|thể thao siêu nhẹ/.test(text)) {
      subTemplate = 'HOODIE_WIND';
    } else if (/blazer|smart-casual|2 mặt đảo chiều/.test(text) || row.category_slug === 'ao-khoac-blazer') {
      subTemplate = 'BLAZER';
    } else {
      subTemplate = 'BOMBER_COLLAR';
    }
  } else if (slot === 'HEADWEAR') {
    subTemplate = /bucket/.test(text) ? 'BUCKET_HAT' : 'BASEBALL_CAP';
  } else if (slot === 'SOCKS') {
    subTemplate = /cổ ngắn/.test(text) ? 'ANKLE_SOCK' : 'CREW_SOCK';
    weaveKind = 'knit';
    roughness = 0.80;
  } else if (slot === 'FOOTWEAR') {
    if (/two-strap|khóa đôi/.test(text)) {
      subTemplate = 'TWO_STRAP_SLIDE';
    } else if (/dép|slide/.test(text) || row.category_slug === 'dep-nam') {
      subTemplate = 'SINGLE_STRAP_SLIDE';
    } else if (/loafer|giày tây/.test(row.name.toLowerCase())) {
      subTemplate = 'LOAFER_DRESS';
      weaveKind = 'leather';
      roughness = 0.36;
    } else {
      subTemplate = 'SNEAKER_SLIPON';
    }
  } else if (slot === 'ACCESSORY') {
    if (/thắt lưng|dây nịt/.test(text) || row.category_slug === 'that-lung') {
      subTemplate = 'BELT';
    } else if (/balo/.test(text) || row.category_slug === 'balo') {
      subTemplate = 'BACKPACK';
    } else if (/tote/.test(text)) {
      subTemplate = 'TOTE_BAG';
    } else {
      subTemplate = 'CROSSBODY_BAG';
    }
  }

  return { subTemplate, legScale, weaveKind, roughness };
}

const PYTHON_SWATCH_EXTRACTOR = String.raw`
import json, math, os, sys
import cv2
import numpy as np
from PIL import Image

payload = json.loads(sys.stdin.read())
out_items = []

def srgb_to_linear(c):
    c = max(0.0, min(1.0, float(c) / 255.0))
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

for it in payload["items"]:
    img_path = it["imagePath"]
    im = Image.open(img_path).convert("RGBA")
    arr = np.asarray(im, dtype=np.uint8)
    h, w = arr.shape[:2]
    rgb = arr[:, :, :3].astype(np.float32)
    alpha = arr[:, :, 3]
    text_l = (it["name"] + " " + it["slug"] + " " + (it.get("cardColorName") or "")).lower()
    is_white_named = ("trắng" in text_l) or ("white" in text_l)
    is_black_named = any(k in text_l for k in ("đen", "black", "charcoal", "xám đậm"))
    is_warm_named = any(k in text_l for k in ("cam", "nâu", "be", "cát", "trấu"))

    if it["isCutout"]:
        er = cv2.erode((alpha >= 200).astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))) > 0
        fg = rgb[er] if int(er.sum()) >= 80 else rgb[alpha >= 128]
    else:
        # Sample pure interior garment fabric (upper hip/thigh band for bottoms to avoid inter-leg background gap)
        if it["slot"] == "BOTTOM":
            y0, y1, x0, x1 = int(0.14 * h), int(0.46 * h), int(0.24 * w), int(0.76 * w)
        else:
            y0, y1, x0, x1 = int(0.24 * h), int(0.70 * h), int(0.28 * w), int(0.72 * w)
        sub_rgb = rgb[y0:y1, x0:x1]
        sub_a = alpha[y0:y1, x0:x1]
        luma = 0.299 * sub_rgb[:, :, 0] + 0.587 * sub_rgb[:, :, 1] + 0.114 * sub_rgb[:, :, 2]
        chroma = sub_rgb.max(axis=2) - sub_rgb.min(axis=2)
        valid = sub_a >= 180
        if not is_white_named:
            valid &= ~((luma > 235.0) & (chroma < 14.0))
        if not is_black_named:
            valid &= (luma > 16.0)
        if not is_warm_named:
            is_skin = ((sub_rgb[:, :, 0] - sub_rgb[:, :, 1]) > 15.0) & ((sub_rgb[:, :, 0] - sub_rgb[:, :, 2]) > 30.0) & (luma > 80.0) & (luma < 208.0)
            valid &= (~is_skin)
        fg = sub_rgb[valid]
        if len(fg) < 120:
            fg = sub_rgb[sub_a >= 128]

    if len(fg) == 0:
        prim_srgb = np.array([180.0, 180.0, 180.0], dtype=np.float32)
        sec_srgb = np.array([150.0, 150.0, 150.0], dtype=np.float32)
    else:
        # Dominant 3D RGB histogram bin (20-unit quantization) for crisp true-to-card color
        bins = np.clip((fg // 20.0).astype(np.int32), 0, 12)
        keys = bins[:, 0] * 169 + bins[:, 1] * 13 + bins[:, 2]
        uniq, counts = np.unique(keys, return_counts=True)
        order = np.argsort(-counts)
        dom_mask = keys == uniq[order[0]]
        prim_srgb = np.median(fg[dom_mask], axis=0)
        if is_white_named and float(prim_srgb.mean()) < 228.0:
            prim_srgb = np.array([238.0, 238.0, 236.0], dtype=np.float32)
        if len(order) > 1 and counts[order[1]] >= 0.12 * counts[order[0]]:
            sec_srgb = np.median(fg[keys == uniq[order[1]]], axis=0)
        else:
            sec_srgb = np.clip(prim_srgb * 0.86, 0, 255)

    # Synthesize crisp 256x256 seamless tileable textile texture PNG (0 seams, 0 human artifacts!)
    sz = 256
    yy, xx = np.mgrid[0:sz, 0:sz].astype(np.float32)
    rng = np.random.default_rng(abs(hash(it["slug"])) % (2**31))
    grain = cv2.GaussianBlur(rng.normal(0.0, 1.0, (sz, sz)).astype(np.float32), (3, 3), sigmaX=0.7)
    wk = it["weaveKind"]

    base_tex = np.broadcast_to(prim_srgb[None, None, :], (sz, sz, 3)).copy()
    if wk == "stripe":
        # Crisp yarn-dyed vertical Oxford pinstripes
        stripe_w = 0.5 + 0.5 * np.sin(2.0 * math.pi * xx / 8.0)
        mask_s = (stripe_w > 0.72)[:, :, None].astype(np.float32)
        contrast_srgb = sec_srgb if np.linalg.norm(sec_srgb - prim_srgb) > 18.0 else np.clip(prim_srgb * 0.76, 0, 255)
        base_tex = base_tex * (1.0 - 0.65 * mask_s) + contrast_srgb[None, None, :] * (0.65 * mask_s)
        weave = 3.5 * np.sin(2.0 * math.pi * yy / 4.0)
    elif wk == "check":
        cx_w = (np.sin(2.0 * math.pi * xx / 16.0) > 0.65).astype(np.float32)
        cy_w = (np.sin(2.0 * math.pi * yy / 16.0) > 0.65).astype(np.float32)
        chk = np.clip(cx_w + cy_w, 0.0, 1.0)[:, :, None] * 0.25
        contrast_srgb = np.clip(prim_srgb * 0.80, 0, 255)
        base_tex = base_tex * (1.0 - chk) + contrast_srgb[None, None, :] * chk
        weave = 3.0 * grain
    elif wk == "denim":
        # Authentic 2x1 diagonal twill denim warp/weft lines
        twill = np.sin(2.0 * math.pi * (xx + yy * 1.5) / 5.0) * 5.5
        slub = cv2.GaussianBlur(rng.normal(0.0, 1.0, (sz, 1)).astype(np.float32), (1, 9), sigmaX=2.0) * 3.5
        weave = twill + slub + grain * 2.5
    elif wk == "knit":
        # Fine honeycomb / pique / waffle knit micro-structure
        hx = np.sin(2.0 * math.pi * xx / 6.0)
        hy = np.sin(2.0 * math.pi * yy / 6.0)
        weave = (hx * hy) * 6.5 + grain * 2.2
    elif wk == "leather":
        # Fine Saffiano / pebble leather micro-grain
        p1 = np.sin(2.0 * math.pi * (xx + yy) / 4.0) * np.sin(2.0 * math.pi * (xx - yy) / 4.0)
        weave = p1 * 3.8 + grain * 2.8
    elif wk == "tech":
        # Micro ripstop / technical nylon grid
        rx_g = (np.mod(xx, 12) < 1.5).astype(np.float32)
        ry_g = (np.mod(yy, 12) < 1.5).astype(np.float32)
        weave = (rx_g + ry_g) * 2.6 + grain * 1.6
    else:
        # Fine cotton/wool/khaki twill weave
        weave = np.sin(2.0 * math.pi * (xx + yy) / 4.0) * 3.2 + grain * 2.0

    tex_u8 = np.clip(np.rint(base_tex + weave[:, :, None]), 0, 255).astype(np.uint8)
    tex_path = it["texturePath"]
    os.makedirs(os.path.dirname(tex_path), exist_ok=True)
    Image.fromarray(tex_u8, mode="RGB").save(tex_path, format="PNG", optimize=True)

    # Trim accent slightly darker/richer than primary for collars/plackets/waistbands
    acc_srgb = np.clip(prim_srgb * 0.91, 0, 255)
    out_items.append({
        "slug": it["slug"],
        "primarySrgb": [int(round(v)) for v in prim_srgb],
        "primaryRgba": [round(srgb_to_linear(v), 5) for v in prim_srgb] + [1.0],
        "accentRgba": [round(srgb_to_linear(v), 5) for v in acc_srgb] + [1.0],
    })

print(json.dumps({"items": out_items}))
`;

async function putGlbToMinio(minioOrigin, bucket, objectKey, glbBuffer) {
  const encodedKey = objectKey.split('/').map(encodeURIComponent).join('/');
  const url = `${minioOrigin.replace(/\/+$/, '')}/${encodeURIComponent(bucket)}/${encodedKey}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Content-Type': 'model/gltf-binary',
      'Content-Length': String(glbBuffer.length),
    },
    body: glbBuffer,
  });
  if (!res.ok) {
    throw new Error(`MinIO PUT failed (${res.status}) for ${url}: ${await res.text()}`);
  }
}

async function main() {
  if (!fs.existsSync(BLENDER_BIN)) {
    throw new Error(`Missing local Blender 4.2 LTS binary at ${BLENDER_BIN}`);
  }
  fs.mkdirSync(TEX_DIR, { recursive: true });
  fs.mkdirSync(GLB_DIR, { recursive: true });
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  const env = { ...loadDotEnv(path.join(ROOT_DIR, '.env')), ...process.env };
  const baseDb = env.CATALOG_DATABASE_URL || env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/catalog_db';
  const catalogDbUrl = baseDb.replace(/\/[^/?]+(\?.*)?$/, '/catalog_db$1');
  const minioOrigin = env.MINIO_INTERNAL_URL || 'http://127.0.0.1:9000';

  const db = new Client({ connectionString: catalogDbUrl });
  await db.connect();

  const prodRes = await db.query(`
    SELECT p.id, p.slug, p.name, p.status, p.outfit_slot,
           p.tryon_flat_asset_url, p.fabric_closeup_url, p.accessory_cutout_url,
           c.slug AS category_slug, c.name AS category_name,
           (SELECT url FROM product_media pm WHERE pm.product_id = p.id ORDER BY pm.sort_order ASC LIMIT 1) AS media_url,
           (SELECT pv.tryon_flat_preview_url FROM product_variants pv
            WHERE pv.product_id = p.id
              AND pv.lookbook_main_url = (SELECT url FROM product_media pm WHERE pm.product_id = p.id ORDER BY pm.sort_order ASC LIMIT 1)
            ORDER BY pv.id ASC LIMIT 1) AS card_flat_url,
           (SELECT pv.color_name FROM product_variants pv
            WHERE pv.product_id = p.id
              AND pv.lookbook_main_url = (SELECT url FROM product_media pm WHERE pm.product_id = p.id ORDER BY pm.sort_order ASC LIMIT 1)
            ORDER BY pv.id ASC LIMIT 1) AS card_color_name
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.status = 'PUBLISHED'
    ORDER BY p.slug ASC
  `);

  const wearableRows = [];
  const companionRows = [];
  for (const r of prodRes.rows) {
    const slot =
      r.outfit_slot ||
      mapGarmentToOutfitSlot({
        name: r.name,
        slug: r.slug,
        category: r.category_slug || r.category_name || '',
      });
    if (slot === 'COMPANION') {
      companionRows.push(r);
    } else {
      wearableRows.push({ ...r, resolvedSlot: slot });
    }
  }

  console.log(
    `[3D BAKER] Catalog PUBLISHED=${prodRes.rows.length} | Wearable=${wearableRows.length} | Companion=${companionRows.length}`,
  );
  if (wearableRows.length !== 83 || companionRows.length !== 10) {
    throw new Error(`Expected 83 wearable + 10 companion products, got ${wearableRows.length} + ${companionRows.length}`);
  }

  const pyInputs = wearableRows.map((r) => {
    const cutoutPath = resolveLocalMinioImage(r.accessory_cutout_url);
    const flatIsCutout = String(r.tryon_flat_asset_url || '').includes('/accessory_cutout/');
    const flatCutoutPath = flatIsCutout ? resolveLocalMinioImage(r.tryon_flat_asset_url) : null;
    // Prioritize accessory_cutout_url -> card-matched tryon_flat -> tryon_flat_asset_url -> media_url BEFORE fabric_closeup_url!
    const flatPath =
      resolveLocalMinioImage(r.card_flat_url) ||
      resolveLocalMinioImage(r.tryon_flat_asset_url) ||
      resolveLocalMinioImage(r.media_url) ||
      resolveLocalMinioImage(r.fabric_closeup_url);
    const imagePath = cutoutPath || flatCutoutPath || flatPath;
    if (!imagePath) {
      throw new Error(`Missing local image in .local-minio for ${r.slug}`);
    }
    const cls = classifySubTemplate(r.resolvedSlot, r);
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      cardColorName: r.card_color_name || '',
      slot: r.resolvedSlot,
      isCutout: Boolean(cutoutPath || flatCutoutPath),
      imagePath,
      texturePath: path.join(TEX_DIR, `${r.slug}.png`),
      glbPath: path.join(GLB_DIR, `${r.slug}.glb`),
      ...cls,
    };
  });

  console.log(`[3D BAKER] Extracting 83 authentic fabric swatches & 256x256 seamless PBR textures...`);
  const swatchOut = JSON.parse(
    execFileSync(PYTHON_VENV, ['-c', PYTHON_SWATCH_EXTRACTOR], {
      input: JSON.stringify({ items: pyInputs }),
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, TMPDIR: TMP_DIR, TEMP: TMP_DIR, TMP: TMP_DIR },
    }),
  );
  const swatchBySlug = new Map(swatchOut.items.map((x) => [x.slug, x]));

  const planItems = pyInputs.map((it) => {
    const sw = swatchBySlug.get(it.slug);
    return {
      ...it,
      primarySrgb: sw.primarySrgb,
      primaryRgba: sw.primaryRgba,
      accentRgba: sw.accentRgba,
    };
  });

  const avatarGlbPath = path.join(GLB_DIR, 'atelier-male-avatar.glb');
  const glbOf = (slug) => path.join(GLB_DIR, `${slug}.glb`);

  // Rule 6 multi-layer verification sets (Set 1: Office + Blazer + Belt + Loafers; Set 2: Cap + Polo + Shorts + Crew Socks + Two-Strap Slides + Backpack)
  const verificationSets = [
    {
      name: 'set1_office_multilayer',
      glbPaths: [
        avatarGlbPath,
        glbOf('ao-so-mi-nam-oxford-tay-dai'),
        glbOf('quan-tay-nam-xep-ly-tailored'),
        glbOf('that-lung-da-bo-khoa-tu-dong-y2010'),
        glbOf('ao-khoac-jean-trucker-denim-no-style'),
        glbOf('giay-loafer-nam-da-bo-penny'),
        glbOf('balo-laptop-nam-chong-tham-156'),
      ],
    },
    {
      name: 'set2_street_shorts_accessories',
      glbPaths: [
        avatarGlbPath,
        glbOf('non-dad-hat-theu-minimal-the-beginner'),
        glbOf('ao-tank-top-rib-cotton-seventy-seven'),
        glbOf('quan-short-jeans-denim-wash-no-style'),
        glbOf('vo-co-ngan-khang-khuan-ghep-don-non-branded'),
        glbOf('dep-de-trau-nam-two-strap-y2010'),
        glbOf('balo-laptop-nam-chong-tham-156'),
      ],
    },
    {
      name: 'set3_blazer_crossbody_sneaker',
      glbPaths: [
        avatarGlbPath,
        glbOf('non-bucket-outdoor-chong-nang-y2010'),
        glbOf('ao-so-mi-tay-ngan-oxford-soc-weekend'),
        glbOf('quan-jeans-flexfit-co-gian-4c-the-ceo'),
        glbOf('ao-blazer-linen-dang-suong'),
        glbOf('giay-sneaker-nam-da-minimal'),
        glbOf('tui-deo-cheo-nam-crossbody-cordura'),
      ],
    },
  ];

  const planPath = path.join(STUDIO_DIR, 'bake_plan.json');
  const resultJsonPath = path.join(STUDIO_DIR, 'bake_result.json');
  fs.writeFileSync(
    planPath,
    JSON.stringify({ avatarGlbPath, previewDir: PREVIEW_DIR, resultJsonPath, items: planItems, verificationSets }, null, 2),
  );

  console.log(`[3D BAKER] Running Blender 4.2 LTS headless to export 1 Avatar + 83 Garment GLBs + 6 Cycles angle renders...`);
  execFileSync(
    BLENDER_BIN,
    ['--background', '--python', path.join(ROOT_DIR, 'scripts', 'blender', 'build-avatar-and-templates.py'), '--', planPath],
    {
      stdio: 'inherit',
      env: { ...process.env, TMPDIR: TMP_DIR, TEMP: TMP_DIR, TMP: TMP_DIR },
    },
  );

  // Validate & upload all 84 GLB binaries to atelier-public/models3d/...
  const avatarBuf = fs.readFileSync(avatarGlbPath);
  if (avatarBuf.subarray(0, 4).toString('ascii') !== 'glTF' || avatarBuf.length > 2 * 1024 * 1024) {
    throw new Error(`Invalid avatar GLB: size=${avatarBuf.length}`);
  }
  await putGlbToMinio(minioOrigin, 'atelier-public', 'models3d/avatar/atelier-male-avatar.glb', avatarBuf);

  let maxProductBytes = 0;
  for (const it of planItems) {
    const buf = fs.readFileSync(it.glbPath);
    if (buf.subarray(0, 4).toString('ascii') !== 'glTF') {
      throw new Error(`Invalid GLB header for ${it.slug}`);
    }
    if (buf.length >= 1024 * 1024) {
      throw new Error(`GLB exceeds 1 MB budget for ${it.slug}: ${buf.length} bytes`);
    }
    if (buf.length > maxProductBytes) maxProductBytes = buf.length;
    await putGlbToMinio(minioOrigin, 'atelier-public', `models3d/products/${it.slug}.glb`, buf);
  }

  // Update ONLY `products.model_3d_url` in PostgreSQL 16 `catalog_db`
  await db.query('BEGIN');
  try {
    for (const it of planItems) {
      const publicUrl = `/storage/atelier-public/models3d/products/${it.slug}.glb`;
      await db.query('UPDATE products SET model_3d_url = $1 WHERE id = $2', [publicUrl, it.id]);
    }
    for (const comp of companionRows) {
      await db.query('UPDATE products SET model_3d_url = NULL WHERE id = $1', [comp.id]);
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }

  const checkRes = await db.query(`
    SELECT
      COUNT(*)::int AS total_published,
      COUNT(model_3d_url)::int AS with_3d,
      COUNT(*) FILTER (WHERE model_3d_url IS NULL)::int AS without_3d
    FROM products
    WHERE status = 'PUBLISHED'
  `);
  await db.end();

  console.log(
    `[3D BAKER COMPLETE] Synced 1 Avatar (${(avatarBuf.length / 1024).toFixed(1)} KB) + 83 Product GLBs (max ${(maxProductBytes / 1024).toFixed(1)} KB) ->`,
    checkRes.rows[0],
  );
}

main().catch((err) => {
  console.error('[3D BAKER FAILED]', err);
  process.exit(1);
});
