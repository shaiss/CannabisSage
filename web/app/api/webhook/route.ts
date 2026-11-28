import { NextRequest, NextResponse } from 'next/server';
import type Stripe from 'stripe';
import { getStripe } from '@/lib/stripe';
import { ensureLicenseForSubscription, syncSubscription } from '@/lib/fulfillment';
import { GENERIC_API_ERROR, logApiError } from '@/lib/api-errors';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const stripe = getStripe();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const body = await req.text();
  const signature = req.headers.get('stripe-signature') || '';

  let event: Stripe.Event;
  if (!secret) {
    logApiError('webhook', new Error('STRIPE_WEBHOOK_SECRET is not configured'));
    return NextResponse.json({ error: GENERIC_API_ERROR }, { status: 500 });
  }
  try {
    event = stripe.webhooks.constructEvent(body, signature, secret);
  } catch (err) {
    logApiError('webhook signature', err);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  // Log event type only — never dump secrets, signatures, or full payloads.
  console.log('stripe webhook', event.type);

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.mode === 'subscription' && session.subscription) {
          const subId = String(session.subscription);
          await ensureLicenseForSubscription(subId, {
            email: session.customer_details?.email || session.customer_email || null,
            customerId: session.customer ? String(session.customer) : null
          });
        }
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription;
        await syncSubscription(sub);
        break;
      }
      default:
        break;
    }
  } catch (err) {
    logApiError('webhook handler', err);
    return NextResponse.json({ error: GENERIC_API_ERROR }, { status: 500 });
  }

  return NextResponse.json({ received: true, type: event.type });
}
