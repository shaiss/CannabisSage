import { NextRequest, NextResponse } from 'next/server';
import { getStripe, objectAllowed } from '@/lib/stripe';
import { ensureLicenseForSubscription, sessionIsComplete } from '@/lib/fulfillment';
import { toEntitlementResponse } from '@/lib/licenses';

const NOT_AVAILABLE = { error: 'Not available' };

/** Success page helper: resolve the license for a settled Checkout session id. */
export async function GET(req: NextRequest) {
  const sessionId = req.nextUrl.searchParams.get('session_id');
  if (!sessionId) {
    return NextResponse.json({ error: 'Missing session_id' }, { status: 400 });
  }
  try {
    const stripe = getStripe();
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    // Require in-mode billing objects (live in production). A session that is out of
    // mode never reaches fulfillment, and the answer carries no detail about why.
    if (!objectAllowed(session, 'session-mode')) {
      return NextResponse.json(NOT_AVAILABLE, { status: 404 });
    }
    // Only a complete, settled session can yield a license.
    if (!sessionIsComplete(session, 'session-paid')) {
      return NextResponse.json(NOT_AVAILABLE, { status: 404 });
    }
    if (!session.subscription) {
      return NextResponse.json(NOT_AVAILABLE, { status: 404 });
    }
    const record = await ensureLicenseForSubscription(String(session.subscription), {
      email: session.customer_details?.email || session.customer_email || null,
      customerId: session.customer ? String(session.customer) : null
    });
    return NextResponse.json({
      ...toEntitlementResponse(record),
      email: record.email || session.customer_details?.email || null
    });
  } catch {
    // Generic on purpose: provider error text is not echoed to the caller.
    return NextResponse.json(NOT_AVAILABLE, { status: 404 });
  }
}
