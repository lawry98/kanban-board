import { redirect } from 'next/navigation';
import { onTestFinished } from 'vitest';

import type { Route } from 'next';

/**
 * What a Server Action's client promise rejects with when the request never completes
 * (offline, aborted). The text is the browser's own, so it must never reach a toast.
 */
export const OFFLINE_ERROR = new TypeError('Failed to fetch');

/**
 * What a Server Action's client promise rejects with when the action *succeeds* and then
 * calls `redirect(url)`: a real Next redirect error, not a lookalike.
 */
export function redirectErrorTo(url: Route): unknown {
  try {
    redirect(url);
  } catch (err) {
    return err;
  }
}

/**
 * Collects the rejections nobody handled during the current test. That is where a rethrown
 * redirect error belongs: Next's router listens for it on `unhandledrejection`. Vitest's own
 * listener, which would fail the run, is detached until the test finishes.
 */
export function collectUnhandledRejections(): unknown[] {
  const reasons: unknown[] = [];
  const collect = (reason: unknown) => void reasons.push(reason);
  const previous = process.listeners('unhandledRejection');

  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', collect);
  onTestFinished(() => {
    process.off('unhandledRejection', collect);
    for (const listener of previous) process.on('unhandledRejection', listener);
  });
  return reasons;
}
