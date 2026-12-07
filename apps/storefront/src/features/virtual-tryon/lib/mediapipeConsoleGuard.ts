'use client';

/**
 * MediaPipe Tasks Vision (Emscripten WASM) writes purely informational lines such as
 * `INFO: Created TensorFlow Lite XNNPACK delegate for CPU.` to `stderr`, which browsers
 * surface as `console.error`. Installing this idempotent guard BEFORE importing or
 * instantiating `@mediapipe/tasks-vision` routes ONLY benign MediaPipe/TFLite `INFO:` and
 * calculator telemetry lines to `console.info`, while preserving every real `console.error`.
 */

const MEDIAPIPE_BENIGN_STDERR_PATTERNS: ReadonlyArray<RegExp> = [
  /^\s*INFO:\s*(Created|Initialized)\s+TensorFlow\s+Lite/i,
  /Created TensorFlow Lite (XNNPACK )?delegate/i,
  /^\s*[IW]\d{4}\s+.*(gl_context|inference_feedback_manager|landmark_projection_calculator)/i,
];

let guardInstalled = false;

function isBenignMediaPipeStderr(args: ReadonlyArray<unknown>): boolean {
  if (args.length === 0) return false;
  const combined = args
    .map((item) => (typeof item === 'string' ? item : ''))
    .join(' ');
  if (!combined) return false;
  return MEDIAPIPE_BENIGN_STDERR_PATTERNS.some((pattern) =>
    pattern.test(combined),
  );
}

export function installMediaPipeConsoleGuard(): void {
  if (guardInstalled || typeof console === 'undefined') return;
  guardInstalled = true;

  const originalError = console.error.bind(console);
  const infoSink = console.info.bind(console);

  console.error = (...args: unknown[]): void => {
    if (isBenignMediaPipeStderr(args)) {
      infoSink(...args);
      return;
    }
    originalError(...args);
  };
}
