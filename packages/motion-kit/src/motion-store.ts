'use client';

import { useEffect, useSyncExternalStore } from 'react';

export interface MotionState {
  readonly scrollLockCount: number;
  readonly introActive: boolean;
  readonly cameraActive: boolean;
  readonly reducedMotion: boolean;
}

export type MotionStoreListener = () => void;

const SERVER_SNAPSHOT: MotionState = Object.freeze({
  scrollLockCount: 0,
  introActive: false,
  cameraActive: false,
  reducedMotion: false,
});

let currentState: MotionState = SERVER_SNAPSHOT;
const storeListeners = new Set<MotionStoreListener>();
let watchersInitialized = false;

function updateState(patch: Partial<MotionState>): void {
  const next: MotionState = Object.freeze({ ...currentState, ...patch });
  if (
    next.scrollLockCount === currentState.scrollLockCount &&
    next.introActive === currentState.introActive &&
    next.cameraActive === currentState.cameraActive &&
    next.reducedMotion === currentState.reducedMotion
  ) return;
  currentState = next;
  for (const listener of storeListeners) {
    try { listener(); } catch { /* isolate listener errors */ }
  }
}

function syncBodyScrollLockAttr(count: number): void {
  if (typeof document === 'undefined' || !document.body) return;
  if (count > 0) document.body.dataset.scrollLocked = 'true';
  else delete document.body.dataset.scrollLocked;
}

export function ensureMotionWatchers(): void {
  if (watchersInitialized || typeof window === 'undefined') return;
  watchersInitialized = true;
  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    updateState({ reducedMotion: mq.matches });
    const onMqChange = (e: MediaQueryListEvent): void => updateState({ reducedMotion: e.matches });
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onMqChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onMqChange);
  }
  if (typeof document !== 'undefined' && document.body) {
    applyCameraActiveState(document.body.dataset.cameraActive === 'true');
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(() => applyCameraActiveState(document.body.dataset.cameraActive === 'true'))
        .observe(document.body, { attributes: true, attributeFilter: ['data-camera-active'] });
    }
  }
}

export const applyCameraActiveState = (active: boolean): void => updateState({ cameraActive: active });
export const getMotionState = (): MotionState => currentState;
export const getServerMotionState = (): MotionState => SERVER_SNAPSHOT;

export function subscribeMotionStore(listener: MotionStoreListener): () => void {
  storeListeners.add(listener);
  return () => { storeListeners.delete(listener); };
}

export function useMotionState(): MotionState {
  const snapshot = useSyncExternalStore(subscribeMotionStore, getMotionState, getServerMotionState);
  useEffect(() => { ensureMotionWatchers(); }, []);
  return snapshot;
}

export function acquireScrollLock(): () => void {
  let released = false;
  const nextCount = currentState.scrollLockCount + 1;
  syncBodyScrollLockAttr(nextCount);
  updateState({ scrollLockCount: nextCount });
  return () => {
    if (released) return;
    released = true;
    const dec = Math.max(0, currentState.scrollLockCount - 1);
    syncBodyScrollLockAttr(dec);
    updateState({ scrollLockCount: dec });
  };
}

export function resetScrollLocks(): void {
  syncBodyScrollLockAttr(0);
  updateState({ scrollLockCount: 0 });
}

export function useScrollLock(active: boolean): void {
  useEffect(() => (active ? acquireScrollLock() : undefined), [active]);
}

// Legacy no-op shims kept for SmoothScrollProvider compatibility during Stage 2
export const setIntroActive = (active: boolean): void => updateState({ introActive: active });
export const setAutoTourActive = (_active: boolean): void => {};
export const setParticleRainActive = (_active: boolean): void => {};
