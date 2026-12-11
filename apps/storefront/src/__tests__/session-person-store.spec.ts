import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
