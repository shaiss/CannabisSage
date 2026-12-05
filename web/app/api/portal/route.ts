import { NextRequest, NextResponse } from 'next/server';
import { getStripe, siteUrl } from '@/lib/stripe';
import { getLicense } from '@/lib/licenses';
import { lookupLicenseViaStripe } from '@/lib/fulfillment';
import { GENERIC_API_ERROR, logApiError } from '@/lib/api-errors';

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
    const customerId = record?.stripeCustomerId || body.customerId;
    if (!customerId) {
      return NextResponse.json(
        { error: 'Activate a license first, or pass a Stripe customer id.' },
        { status: 400 }
      );
    }

    const stripe = getStripe();
    const portal = await stripe.billingPortal.sessions.create({
      customer: String(customerId),
      return_url: `${siteUrl()}/account`
    });
    return NextResponse.json({ url: portal.url });
  } catch (err) {
    logApiError('portal', err);
    return NextResponse.json({ error: GENERIC_API_ERROR }, { status: 500 });
  }
}
