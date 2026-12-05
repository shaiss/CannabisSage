import type Stripe from 'stripe';
import { generateLicenseKey, upsertLicense, findBySubscriptionId, type LicenseRecord } from './licenses';
import { getStripe, objectAllowed } from './stripe';
import { BillingUnavailableError, sourceAllowed, sourceForEnv } from './billing-mode';

function periodEndIso(sub: Stripe.Subscription): string | null {
  const end =
    (sub as Stripe.Subscription & { current_period_end?: number }).current_period_end ??
    (sub as { items?: { data?: Array<{ current_period_end?: number }> } }).items?.data?.[0]
      ?.current_period_end;
  if (!end) return null;
  return new Date(end * 1000).toISOString();
}

function mapStatus(status: Stripe.Subscription.Status): LicenseRecord['status'] {
  if (status === 'active' || status === 'trialing') return 'active';
  if (status === 'past_due') return 'past_due';
  if (status === 'canceled' || status === 'unpaid' || status === 'incomplete_expired') return 'canceled';
  return 'inactive';
}

export async function ensureLicenseForSubscription(
  subscriptionId: string,
  opts: { email?: string | null; customerId?: string | null } = {}
): Promise<LicenseRecord> {
  const stripe = getStripe();
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  // Require live-mode billing objects in production (test-mode only outside it, flag on).
  if (!objectAllowed(sub, 'ensure-subscription')) throw new BillingUnavailableError();
  const existingKey = sub.metadata?.license_key;
  const existing = await findBySubscriptionId(subscriptionId);

  let licenseKey = (existingKey || existing?.licenseKey || generateLicenseKey()).toUpperCase();

  if (!existingKey || existingKey !== licenseKey) {
    await stripe.subscriptions.update(subscriptionId, {
      metadata: {
        ...sub.metadata,
        license_key: licenseKey,
        product: 'cannabis-sage-pro'
      }
    });
  }

  if (opts.customerId || sub.customer) {
    const customerId = String(opts.customerId || sub.customer);
    try {
      await stripe.customers.update(customerId, {
        metadata: {
          license_key: licenseKey,
          product: 'cannabis-sage-pro'
        }
      });
    } catch {
      /* ignore customer update failures */
    }
  }

  return upsertLicense({
    licenseKey,
    status: mapStatus(sub.status),
    email: opts.email || existing?.email || null,
    stripeCustomerId: String(opts.customerId || sub.customer || '') || null,
    stripeSubscriptionId: subscriptionId,
    currentPeriodEnd: periodEndIso(sub),
    source: sourceForEnv()
  });
}

export async function syncSubscription(subscription: Stripe.Subscription): Promise<LicenseRecord | null> {
  // Out-of-mode subscriptions are ignored: no read, no write.
  if (!objectAllowed(subscription, 'sync-subscription')) return null;
  const key = subscription.metadata?.license_key;
  const existing = await findBySubscriptionId(subscription.id);
  const licenseKey = (key || existing?.licenseKey || '').toUpperCase();
  if (!licenseKey) {
    // Create if missing (e.g. subscription created outside our checkout flow)
    return ensureLicenseForSubscription(subscription.id, {
      customerId: String(subscription.customer || '')
    });
  }
  return upsertLicense({
    licenseKey,
    status: mapStatus(subscription.status),
    email: existing?.email || null,
    stripeCustomerId: String(subscription.customer || existing?.stripeCustomerId || '') || null,
    stripeSubscriptionId: subscription.id,
    currentPeriodEnd: periodEndIso(subscription),
    source: sourceForEnv()
  });
}

const CSG_KEY_RE = /^CSG-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

/** Stripe is source of truth; Neon (or local .data under ALLOW_DEV_MOCK) is the durable cache. */
export async function lookupLicenseViaStripe(licenseKey: string): Promise<LicenseRecord | null> {
  const key = licenseKey.trim().toUpperCase();
  // Reject anything that is not a CSG key before interpolating into Stripe Search syntax.
  if (!CSG_KEY_RE.test(key)) return null;
  try {
    const stripe = getStripe();
    const result = await stripe.subscriptions.search({
      query: `metadata['license_key']:'${key}'`,
      limit: 1
    });
    // Only an in-mode subscription can satisfy the lookup.
    const sub = result.data.find((s) => objectAllowed(s, 'lookup-subscription'));
    if (!sub) return null;
    return syncSubscription(sub);
  } catch {
    return null;
  }
}

/** A Checkout session counts only when it is complete and settled (or needs no payment). */
export function sessionIsComplete(
  session: { status?: string | null; payment_status?: string | null },
  _label: string
): boolean {
  return (
    session.status === 'complete' &&
    (session.payment_status === 'paid' || session.payment_status === 'no_payment_required')
  );
}

/**
 * Read-time gate for activate / validate / portal: returns the record when it may
 * be entitled in this environment, otherwise null (callers answer as for "not found").
 *
 * - source comp: stays valid (hand-issued, no billing object involved).
 * - source live: valid in production only.
 * - source test: valid only outside production with the explicit flag.
 * - source unknown (column absent or row predates it): a row with no subscription
 *   id is a comp (same rule the source migration backfills); a row with one is
 *   classified by asking Stripe, and must pass the same environment guard as any
 *   other Stripe object. Lookup errors fail closed.
 */
export async function requireEntitledRecord(
  record: LicenseRecord | null,
  _label: string
): Promise<LicenseRecord | null> {
  if (!record) return null;
  if (record.source) return sourceAllowed(record.source) ? record : null;
  if (!record.stripeSubscriptionId) return record;
  try {
    const sub = await getStripe().subscriptions.retrieve(record.stripeSubscriptionId);
    if (!objectAllowed(sub, 'unknown-source-row')) return null;
    return { ...record, source: sourceForEnv() };
  } catch {
    return null;
  }
}
