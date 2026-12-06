import Stripe from 'stripe';
import {accountId} from './entitlements.mjs';

export class BillingActionError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function billingConfigFromEnv(env) {
  const names = ['ORBIT_STRIPE_TEST_SECRET', 'ORBIT_STRIPE_WEBHOOK_SECRET',
    'ORBIT_STRIPE_PRICE_ID', 'ORBIT_BILLING_RETURN_URL'];
  if (!names.some(name => env[name])) return null;
  for (const name of names) if (!env[name]?.trim()) throw new Error(`${name} is required for test billing.`);
  if (!/^sk_test_[A-Za-z0-9]+$/.test(env.ORBIT_STRIPE_TEST_SECRET) ||
      !/^whsec_[A-Za-z0-9]+$/.test(env.ORBIT_STRIPE_WEBHOOK_SECRET) ||
      !/^price_[A-Za-z0-9]+$/.test(env.ORBIT_STRIPE_PRICE_ID)) {
    throw new Error('Stripe test credentials and a valid price ID are required.');
  }
  let url;
  try { url = new URL(env.ORBIT_BILLING_RETURN_URL); }
  catch { throw new Error('ORBIT_BILLING_RETURN_URL must be an HTTPS URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('ORBIT_BILLING_RETURN_URL must be an HTTPS URL without credentials or query parameters.');
  }
  return {secret: env.ORBIT_STRIPE_TEST_SECRET, webhookSecret: env.ORBIT_STRIPE_WEBHOOK_SECRET,
    price: env.ORBIT_STRIPE_PRICE_ID, returnUrl: url.href};
}

export function createBilling(db, issuer, config, stripe = new Stripe(config.secret)) {
  const pendingAccounts = new Map();
  const pendingSubscriptions = new Map();

  function serialize(map, key, work) {
    const previous = map.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(work);
    map.set(key, current);
    return current.finally(() => {
      if (map.get(key) === current) map.delete(key);
    });
  }

  async function customerFor(account) {
    const saved = db.prepare('SELECT customer FROM billing_customers WHERE account = ?').get(account);
    if (saved) return saved.customer;
    const customer = await stripe.customers.create({metadata: {orbit_account: account}},
      {idempotencyKey: `orbit-customer-${account}`});
    if (customer.livemode !== false || typeof customer.id !== 'string') throw new Error('Invalid Stripe customer.');
    db.prepare('INSERT INTO billing_customers (account, customer) VALUES (?, ?)').run(account, customer.id);
    return customer.id;
  }

  async function checkout(subject) {
    const account = accountId(issuer, subject);
    return serialize(pendingAccounts, account, async () => {
      const customer = await customerFor(account);
      const paid = db.prepare('SELECT 1 FROM billing_subscriptions WHERE account = ? AND expires_at > ?')
        .get(account, Math.floor(Date.now() / 1000));
      if (paid) throw new BillingActionError('A subscription already exists; use the billing portal.', 409);
      const saved = db.prepare('SELECT session FROM billing_checkouts WHERE account = ?').get(account);
      if (saved) {
        const session = await stripe.checkout.sessions.retrieve(saved.session);
        if (session.livemode !== false || session.customer !== customer) throw new Error('Invalid checkout session.');
        if (session.status === 'complete') {
          throw new BillingActionError('Subscription is being processed; use the billing portal.', 409);
        }
        if (session.status === 'open' && session.expires_at > Math.floor(Date.now() / 1000)) {
          if (typeof session.url !== 'string' || new URL(session.url).origin !== 'https://checkout.stripe.com') {
            throw new Error('Invalid checkout session.');
          }
          return session.url;
        }
        if (session.status !== 'expired') throw new Error('Checkout session status is unavailable.');
        db.prepare('DELETE FROM billing_checkouts WHERE account = ?').run(account);
      }
      const session = await stripe.checkout.sessions.create({
        customer, mode: 'subscription', line_items: [{price: config.price, quantity: 1}],
        success_url: config.returnUrl, cancel_url: config.returnUrl
      }, {idempotencyKey: `orbit-checkout-${account}-${Math.floor(Date.now() / 3600000)}`});
      if (session.livemode !== false || typeof session.id !== 'string' || session.status !== 'open' ||
          session.customer !== customer || typeof session.url !== 'string' ||
          new URL(session.url).origin !== 'https://checkout.stripe.com') throw new Error('Invalid checkout session.');
      db.prepare('INSERT INTO billing_checkouts (account, session) VALUES (?, ?)').run(account, session.id);
      return session.url;
    });
  }

  async function portal(subject) {
    const account = accountId(issuer, subject);
    const saved = db.prepare('SELECT customer FROM billing_customers WHERE account = ?').get(account);
    if (!saved) throw new BillingActionError('No billing customer exists for this account.', 404);
    const session = await stripe.billingPortal.sessions.create({customer: saved.customer, return_url: config.returnUrl});
    if (typeof session.url !== 'string' || new URL(session.url).origin !== 'https://billing.stripe.com') {
      throw new Error('Invalid billing portal session.');
    }
    return session.url;
  }

  async function reconcile(subscriptionId, expectedCustomer) {
    if (typeof subscriptionId !== 'string' || !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) {
      throw new Error('Invalid subscription ID.');
    }
    return serialize(pendingSubscriptions, subscriptionId, async () => {
      const subscription = await stripe.subscriptions.retrieve(subscriptionId);
      if (subscription.livemode !== false || subscription.id !== subscriptionId ||
          typeof subscription.customer !== 'string') throw new Error('Invalid Stripe subscription.');
      if (expectedCustomer && subscription.customer !== expectedCustomer) {
        throw new Error('Subscription does not belong to the billing customer.');
      }
      const account = db.prepare('SELECT account FROM billing_customers WHERE customer = ?').get(subscription.customer);
      if (!account) {
        db.prepare('DELETE FROM billing_subscriptions WHERE subscription = ?').run(subscriptionId);
        return;
      }
      if (!subscription.items || subscription.items.has_more || !Array.isArray(subscription.items.data)) {
        throw new Error('Could not verify subscription items.');
      }
      const item = subscription.items.data.find(entry => entry.price?.id === config.price);
      if (item && subscription.status === 'active' && !Number.isSafeInteger(item.current_period_end)) {
        throw new Error('Subscription period is unavailable.');
      }
      const expiry = subscription.status === 'active' && subscription.collection_method === 'charge_automatically' &&
        !subscription.pause_collection && Number.isSafeInteger(item?.current_period_end)
        ? item.current_period_end : 0;
      db.prepare('INSERT INTO billing_subscriptions (subscription, account, expires_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(subscription) DO UPDATE SET account = excluded.account, expires_at = excluded.expires_at')
        .run(subscriptionId, account.account, expiry);
      if (['canceled', 'incomplete_expired', 'unpaid'].includes(subscription.status)) {
        const remaining = db.prepare('SELECT 1 FROM billing_subscriptions WHERE account = ? AND expires_at > ?')
          .get(account.account, Math.floor(Date.now() / 1000));
        if (!remaining) db.prepare('DELETE FROM billing_checkouts WHERE account = ?').run(account.account);
      }
    });
  }

  async function reconcileAccount(subject) {
    const account = accountId(issuer, subject);
    return serialize(pendingAccounts, account, async () => {
      const customer = db.prepare('SELECT customer FROM billing_customers WHERE account = ?').get(account);
      if (!customer) return;
      const ids = new Set(db.prepare('SELECT subscription FROM billing_subscriptions WHERE account = ?')
        .all(account).map(row => row.subscription));
      const checkout = db.prepare('SELECT session FROM billing_checkouts WHERE account = ?').get(account);
      if (checkout) {
        const session = await stripe.checkout.sessions.retrieve(checkout.session);
        if (session.id !== checkout.session || session.livemode !== false ||
            session.mode !== 'subscription' || session.customer !== customer.customer) {
          throw new Error('Invalid checkout session.');
        }
        if (session.status === 'complete') {
          if (typeof session.subscription !== 'string') throw new Error('Checkout subscription is unavailable.');
          ids.add(session.subscription);
        } else if (!['open', 'expired'].includes(session.status)) {
          throw new Error('Checkout session status is unavailable.');
        }
      }
      for (const id of ids) await reconcile(id, customer.customer);
    });
  }

  function verifyWebhook(rawBody, signature) {
    const event = stripe.webhooks.constructEvent(rawBody, signature, config.webhookSecret);
    if (event.livemode !== false) throw new Error('Live Stripe events are not accepted.');
    return event;
  }

  async function processWebhook(event) {
    let subscriptionId;
    if (event.type.startsWith('customer.subscription.')) subscriptionId = event.data?.object?.id;
    else if (event.type === 'checkout.session.completed') subscriptionId = event.data?.object?.subscription;
    else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
      subscriptionId = event.data?.object?.parent?.subscription_details?.subscription ??
        event.data?.object?.subscription;
    } else return;
    if (subscriptionId) await reconcile(subscriptionId);
  }

  return {checkout, portal, reconcileAccount, verifyWebhook, processWebhook};
}
