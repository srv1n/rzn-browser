export const ACTIVITY_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_PENDING_RESULT_MS = 24 * 60 * 60_000;
export const MAX_RESULT_BYTES = 512 * 1024;

const failureClasses = new Set([
  'selector_not_found', 'timeout', 'navigation', 'auth_wall', 'site_challenge', 'popup_blocked',
  'engine_error', 'cancelled', 'browser_unavailable', 'unknown',
]);

export const safeFailureClass = (value: unknown): string | null =>
  typeof value === 'string' && failureClasses.has(value) ? value : null;
