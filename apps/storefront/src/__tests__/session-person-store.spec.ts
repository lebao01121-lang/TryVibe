import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PipMirrorStore } from '../features/virtual-tryon/vton/pipMirrorStore';
import {
  SessionPersonFrameStore,
  type SessionPersonStoreChangeReason,
} from '../features/virtual-tryon/vton/sessionPersonStore';
import type { SessionPersonFrame } from '../features/virtual-tryon/vton/types';

function makeFrame(overrides?: Partial<SessionPersonFrame>): SessionPersonFrame {
  const now = Date.now();
  return {
    frameId: 'frame-test-1',
    frameHash: 'hash-test-1',
    dataUrl: `data:image/jpeg;base64,${'A'.repeat(32)}`,
    width: 768,
    height: 1024,
    source: 'camera',
    label: 'Chân dung kiểm thử',
    poseLandmarks: [],
    ambientRgb: [128, 128, 128],
    isFullBodyCaptured: true,
    capturedAt: now,
    expiresAt: now + 60_000,
    ...overrides,
  };
}

describe('SessionPersonFrameStore change reasons', () => {
  it('emits updated on setFrame and manual_clear on clearFrame (never expired)', () => {
    const store = new SessionPersonFrameStore();
    const reasons: SessionPersonStoreChangeReason[] = [];
    const unsub = store.subscribe((reason) => {
      reasons.push(reason);
    });

    try {
      store.setFrame(makeFrame());
      assert.ok(store.getFrame() !== null);

      store.clearFrame(true);
      assert.equal(store.getFrame(), null);
      assert.deepEqual(reasons, ['updated', 'manual_clear']);
    } finally {
      unsub();
      store.clearFrame(true);
    }
  });

  it('emits expired when the TTL auto-purge timer fires', async () => {
    const store = new SessionPersonFrameStore();
    const reasons: SessionPersonStoreChangeReason[] = [];
    const unsub = store.subscribe((reason) => {
      reasons.push(reason);
    });

    try {
      const now = Date.now();
      store.setFrame(makeFrame({ capturedAt: now, expiresAt: now + 40 }));
      await new Promise((resolve) => setTimeout(resolve, 140));

      assert.equal(store.getFrame(), null);
      assert.deepEqual(reasons, ['updated', 'expired']);
    } finally {
      unsub();
      store.clearFrame(true);
    }
  });

  it('remains compatible with zero-argument listeners', () => {
    const store = new SessionPersonFrameStore();
    let calls = 0;
    const unsub = store.subscribe(() => {
      calls += 1;
    });

    try {
      store.setFrame(makeFrame());
      store.clearFrame(false);
      assert.equal(calls, 2);
    } finally {
      unsub();
      store.clearFrame(true);
    }
  });
});

describe('PipMirrorStore 900s portrait retention & PhotoUploadGate local-only WASM invariants', () => {
  it('auto-purges personFrame and resultDataUrl on TTL expiry even when savedLooks is empty', async () => {
    const personStore = new SessionPersonFrameStore();
    const pip = new PipMirrorStore(personStore);
    const now = Date.now();
    const shortLivedFrame = makeFrame({ capturedAt: now, expiresAt: now + 50 });

    pip.minimizeFromModal({
      activeGarment: {
        productId: 'prod-pip-1',
        name: 'Áo sơ mi Linen',
        imageUrl: '/shirt.webp',
      },
      personFrame: shortLivedFrame,
      privacyConsent: true,
      resultDataUrl: 'data:image/webp;base64,PIP_RESULT',
      providerBadge: 'CatVTON',
      lightingPreset: 'atelier',
      capabilities: null,
    });

    assert.equal(pip.getSnapshot().savedLooks.length, 0);
    assert.ok(pip.getSnapshot().personFrame !== null);
    assert.equal(pip.getSnapshot().resultDataUrl, 'data:image/webp;base64,PIP_RESULT');

    await new Promise((resolve) => setTimeout(resolve, 150));

    const snap = pip.getSnapshot();
    assert.equal(snap.personFrame, null);
    assert.equal(snap.resultDataUrl, null);
    assert.equal(snap.providerBadge, null);
    pip.closePip();
  });

  it('wipes personFrame, resultDataUrl, and privacyConsent immediately on closePip() and on personStore expiry', async () => {
    const personStore = new SessionPersonFrameStore();
    const pip = new PipMirrorStore(personStore);
    const frame = personStore.setFrame(
      makeFrame({ capturedAt: Date.now(), expiresAt: Date.now() + 60 }),
    );

    pip.minimizeFromModal({
      activeGarment: null,
      personFrame: frame,
      privacyConsent: true,
      resultDataUrl: 'data:image/webp;base64,PIP_RESULT_2',
      providerBadge: 'CatVTON',
      lightingPreset: 'atelier',
      capabilities: null,
    });

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(pip.getSnapshot().personFrame, null);
    assert.equal(pip.getSnapshot().resultDataUrl, null);

    // Re-populate and verify closePip() immediate wipe
    pip.minimizeFromModal({
      activeGarment: null,
      personFrame: makeFrame(),
      privacyConsent: true,
      resultDataUrl: 'data:image/webp;base64,PIP_RESULT_3',
      providerBadge: 'CatVTON',
      lightingPreset: 'atelier',
      capabilities: null,
    });
    pip.closePip();

    const closed = pip.getSnapshot();
    assert.equal(closed.isOpen, false);
    assert.equal(closed.personFrame, null);
    assert.equal(closed.resultDataUrl, null);
    assert.equal(closed.privacyConsent, false);
  });

  it('enforces local-only /models/wasm in PhotoUploadGate with zero external CDN URLs', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const uploadGateSrc = fs.readFileSync(
      path.resolve(here, '../features/virtual-tryon/PhotoUploadGate.tsx'),
      'utf8',
    );
    assert.equal(/jsdelivr|googleapis|@latest/i.test(uploadGateSrc), false);
    assert.ok(uploadGateSrc.includes("'/models/wasm'"));
    assert.ok(uploadGateSrc.includes("'/models/pose_landmarker_lite.task'"));
  });
});
