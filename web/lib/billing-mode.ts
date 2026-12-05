/**
 * Billing mode guard (provider-agnostic).
 *
 * Rule: require live-mode billing objects in production; allow test-mode billing
 * objects only outside production and only behind an explicit flag.
 *
 *   production  (VERCEL_ENV === 'production'): object live AND key live.
 *   everything else: object test AND key test AND ALLOW_TEST_MODE_FULFILLMENT=1.
 *
 * Unknown/missing mode on either side fails closed. Nothing here is inferred from
 * a key prefix: provider adapters classify their own keys and objects, then call
 * billingModeGuard. A future provider port reuses this unchanged.
 */

export type EnvVars = Record<string, string | undefined>;

/** Where a license row came from. Stored in the optional `licenses.source` column. */
export type LicenseSource = 'comp' | 'live' | 'test';
export const LICENSE_SOURCES: readonly LicenseSource[] = ['comp', 'live', 'test'];

export class BillingUnavailableError extends Error {
  constructor() {
    super('not available');
    this.name = 'BillingUnavailableError';
  }
}

export function isProductionEnv(env: EnvVars = process.env): boolean {
  return env.VERCEL_ENV === 'production';
}

/** Explicit, default-off flag. Ignored in production. */
export function testFlagOn(env: EnvVars = process.env): boolean {
  return env.ALLOW_TEST_MODE_FULFILLMENT === '1';
}

/** Test-mode billing (and any dev-mock path) is usable only outside production, flag on. */
export function testBillingEnabled(env: EnvVars = process.env): boolean {
  return !isProductionEnv(env) && testFlagOn(env);
}

export function billingModeGuard(opts: {
  env?: EnvVars;
  objectLive: boolean | null | undefined;
  keyLive: boolean | null | undefined;
}): boolean {
  const env = opts.env ?? process.env;
  if (isProductionEnv(env)) return opts.objectLive === true && opts.keyLive === true;
  return testBillingEnabled(env) && opts.objectLive === false && opts.keyLive === false;
}

/** The source to stamp on rows written from a guard-approved object in this environment. */
export function sourceForEnv(env: EnvVars = process.env): LicenseSource {
  return isProductionEnv(env) ? 'live' : 'test';
}

/** May a row with this source activate/validate in this environment? */
export function sourceAllowed(source: LicenseSource, env: EnvVars = process.env): boolean {
  if (source === 'comp') return true;
  if (isProductionEnv(env)) return source === 'live';
  return source === 'test' && testFlagOn(env);
}
