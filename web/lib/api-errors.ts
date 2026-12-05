/** Client-facing message for unexpected 500s. Do not interpolate Error.message. */
export const GENERIC_API_ERROR = 'Something went wrong. Please try again.';

/** Log the internal detail server-side. Never log secrets, request bodies, or raw env values. */
export function logApiError(scope: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : 'Unknown error';
  console.error(scope, detail);
}
