import { NextRequest, NextResponse } from 'next/server';
import { getStripe, siteUrl } from '@/lib/stripe';
import { getLicense } from '@/lib/licenses';
import { lookupLicenseViaStripe } from '@/lib/fulfillment';
import { GENERIC_API_ERROR, logApiError } from '@/lib/api-errors';

const PORTAL_LICENSE_REQUIRED = 'Activate a license first.';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const licenseKey = String(body.licenseKey || '')
      .trim()
      .toUpperCase();
    if (!licenseKey) {
      return NextResponse.json({ error: PORTAL_LICENSE_REQUIRED }, { status: 400 });
    }

    let record = await getLicense(licenseKey);
    if (!record) {
      record = await lookupLicenseViaStripe(licenseKey);
    }
    const customerId = record?.stripeCustomerId;
    if (!customerId) {
      return NextResponse.json({ error: PORTAL_LICENSE_REQUIRED }, { status: 400 });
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
