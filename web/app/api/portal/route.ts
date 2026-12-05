import { NextRequest, NextResponse } from 'next/server';
import { getStripe, siteUrl } from '@/lib/stripe';
import { BillingUnavailableError } from '@/lib/billing-mode';
import { getLicense } from '@/lib/licenses';
import { lookupLicenseViaStripe, requireEntitledRecord } from '@/lib/fulfillment';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const licenseKey = String(body.licenseKey || '')
      .trim()
      .toUpperCase();
    let record = licenseKey ? await getLicense(licenseKey) : null;
    if (licenseKey && !record) {
      record = await lookupLicenseViaStripe(licenseKey);
    }
    record = await requireEntitledRecord(record, 'portal');
    // The customer comes only from an entitled license record, never from the request body.
    const customerId = record?.stripeCustomerId;
    if (!customerId) {
      return NextResponse.json({ error: 'Activate a license first.' }, { status: 400 });
    }

    const stripe = getStripe();
    const portal = await stripe.billingPortal.sessions.create({
      customer: String(customerId),
      return_url: `${siteUrl()}/account`
    });
    return NextResponse.json({ url: portal.url });
  } catch (err) {
    if (err instanceof BillingUnavailableError) {
      return NextResponse.json({ error: 'Not available' }, { status: 503 });
    }
    const message = err instanceof Error ? err.message : 'Portal session failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
