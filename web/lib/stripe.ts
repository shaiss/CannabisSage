import Stripe from 'stripe';
import { BillingUnavailableError, billingModeGuard } from './billing-mode';

let client: Stripe | null = null;

/** true = live key, false = test key, null = unknown (fails closed). */
export function stripeKeyIsLive(key: string | undefined | null): boolean | null {
  const k = String(key || '');
  if (/^(sk|rk)_live_/.test(k)) return true;
  if (/^(sk|rk)_test_/.test(k)) return false;
  return null;
}

/** Mode of a Stripe object: true = live, false = test, null = unknown. */
function objectIsLive(obj: { livemode?: boolean | null } | null | undefined): boolean | null {
  if (obj && obj.livemode === true) return true;
  if (obj && obj.livemode === false) return false;
  return null;
}

/**
 * Environment guard for the client itself: production needs a live key; anything
 * else needs a test key plus the explicit non-production flag. Otherwise the
 * billing provider is unavailable and nothing downstream can run.
 */
export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    throw new Error('STRIPE_SECRET_KEY is not configured');
  }
  const keyLive = stripeKeyIsLive(key);
  if (!billingModeGuard({ objectLive: keyLive, keyLive })) {
    throw new BillingUnavailableError();
  }
  if (!client) {
    client = new Stripe(key);
  }
  return client;
}

/** Per-object guard (session, subscription, event) under this deployment's key. */
export function objectAllowed(
  obj: { livemode?: boolean | null } | null | undefined,
  _label: string
): boolean {
  return billingModeGuard({
    objectLive: objectIsLive(obj),
    keyLive: stripeKeyIsLive(process.env.STRIPE_SECRET_KEY)
  });
}

export function siteUrl(): string {
  const url = process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000';
  return url.replace(/\/$/, '');
}

export function randomSuffix(len = 8): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}
