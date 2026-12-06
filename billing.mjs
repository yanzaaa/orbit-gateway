import Stripe from 'stripe';
import {accountId, grantCredits} from './entitlements.mjs';

export class BillingActionError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const PRICE = /^price_[A-Za-z0-9]+$/;
const PLAN_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

function parsePlans(env) {
  if (!env.ORBIT_PLANS_JSON?.trim()) {
    if (!PRICE.test(env.ORBIT_STRIPE_PRICE_ID || '')) {
      throw new Error('ORBIT_PLANS_JSON or a valid ORBIT_STRIPE_PRICE_ID is required for billing.');
    }
    return [{id: 'pro', name: 'Pro', description: '', mode: 'subscription', price: env.ORBIT_STRIPE_PRICE_ID}];
  }
  let input;
  try { input = JSON.parse(env.ORBIT_PLANS_JSON); }
  catch { throw new Error('ORBIT_PLANS_JSON must be valid JSON.'); }
  if (!Array.isArray(input) || !input.length || input.length > 12) {
    throw new Error('ORBIT_PLANS_JSON must be a list of 1 to 12 plans.');
  }
  const ids = new Set();
  const prices = new Set();
  return input.map(plan => {
    if (!plan || typeof plan !== 'object' || Array.isArray(plan) || !PLAN_ID.test(plan.id) ||
        typeof plan.name !== 'string' || !plan.name.trim() || plan.name.length > 40 ||
        (plan.description !== undefined && (typeof plan.description !== 'string' || plan.description.length > 200)) ||
        !['subscription', 'payment'].includes(plan.mode) || !PRICE.test(plan.price || '') ||
        (plan.mode === 'subscription' && !(Number.isSafeInteger(plan.dailyLimit) && plan.dailyLimit > 0)) ||
        (plan.mode === 'payment' && !(Number.isSafeInteger(plan.credits) && plan.credits > 0))) {
      throw new Error('Each plan needs an id, name, mode, price, and a dailyLimit (subscription) or credits (payment).');
    }
    if (ids.has(plan.id) || prices.has(plan.price)) throw new Error('Plan ids and prices must be unique.');
    ids.add(plan.id);
    prices.add(plan.price);
    return {id: plan.id, name: plan.name.trim(), description: plan.description?.trim() || '', mode: plan.mode,
      price: plan.price, ...(plan.mode === 'subscription' ? {dailyLimit: plan.dailyLimit} : {credits: plan.credits})};
  });
}

export function billingConfigFromEnv(env) {
  const names = ['ORBIT_STRIPE_SECRET_KEY', 'ORBIT_STRIPE_TEST_SECRET', 'ORBIT_STRIPE_WEBHOOK_SECRET',
    'ORBIT_STRIPE_PRICE_ID', 'ORBIT_PLANS_JSON', 'ORBIT_BILLING_RETURN_URL'];
  if (!names.some(name => env[name])) return null;
  let secret;
  if (env.ORBIT_STRIPE_SECRET_KEY) {
    secret = env.ORBIT_STRIPE_SECRET_KEY.trim();
    if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/.test(secret)) {
      throw new Error('ORBIT_STRIPE_SECRET_KEY must be a Stripe secret or restricted key.');
    }
  } else {
    secret = env.ORBIT_STRIPE_TEST_SECRET?.trim() || '';
    if (!/^sk_test_[A-Za-z0-9]+$/.test(secret)) {
      throw new Error('Stripe test credentials are required in ORBIT_STRIPE_TEST_SECRET, or set ORBIT_STRIPE_SECRET_KEY.');
    }
  }
  if (!/^whsec_[A-Za-z0-9]+$/.test(env.ORBIT_STRIPE_WEBHOOK_SECRET || '')) {
    throw new Error('A valid ORBIT_STRIPE_WEBHOOK_SECRET is required for billing.');
  }
  let url;
  try { url = new URL(env.ORBIT_BILLING_RETURN_URL); }
  catch { throw new Error('ORBIT_BILLING_RETURN_URL must be an HTTPS URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('ORBIT_BILLING_RETURN_URL must be an HTTPS URL without credentials or query parameters.');
  }
  return {secret, live: secret.includes('_live_'), webhookSecret: env.ORBIT_STRIPE_WEBHOOK_SECRET,
    plans: parsePlans(env), returnUrl: url.href};
}

export function createBilling(db, issuer, config, stripe = new Stripe(config.secret)) {
  const pendingAccounts = new Map();
  const pendingSubscriptions = new Map();
  const plansById = new Map(config.plans.map(plan => [plan.id, plan]));
  const subscriptionPlans = config.plans.filter(plan => plan.mode === 'subscription');
  let catalog = null;

  const now = () => Math.floor(Date.now() / 1000);
  const checkLive = value => value === config.live;
  const checkoutUrl = session => typeof session.url === 'string' &&
    new URL(session.url).origin === 'https://checkout.stripe.com';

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
    if (!checkLive(customer.livemode) || typeof customer.id !== 'string') throw new Error('Invalid Stripe customer.');
    db.prepare('INSERT INTO billing_customers (account, customer) VALUES (?, ?)').run(account, customer.id);
    return customer.id;
  }

  function hasSubscription(account) {
    return Boolean(db.prepare('SELECT 1 FROM billing_subscriptions WHERE account = ? AND expires_at > ?')
      .get(account, now()));
  }

  // Grants a paid one-time checkout's credits exactly once. Returns true when the session is fulfilled.
  function fulfillPayment(session, expectedAccount) {
    if (session.mode !== 'payment' || !checkLive(session.livemode) || typeof session.id !== 'string') {
      throw new Error('Invalid payment session.');
    }
    if (session.status !== 'complete' || session.payment_status !== 'paid') return false;
    const owner = db.prepare('SELECT account FROM billing_customers WHERE customer = ?').get(session.customer);
    if (!owner || (expectedAccount && owner.account !== expectedAccount)) {
      throw new Error('Payment does not belong to a known billing customer.');
    }
    const plan = plansById.get(session.metadata?.orbit_plan);
    if (!plan || plan.mode !== 'payment') throw new Error('Payment session plan is unknown.');
    grantCredits(db, owner.account, session.id, plan.credits);
    db.prepare('DELETE FROM billing_checkouts WHERE account = ? AND session = ?').run(owner.account, session.id);
    return true;
  }

  function savedPlan(row, session) {
    return plansById.get(row.plan) ||
      (!row.plan && session.mode === 'subscription' ? subscriptionPlans[0] : undefined);
  }

  async function checkout(subject, planId) {
    const plan = planId === undefined ? config.plans[0] : plansById.get(planId);
    if (!plan) throw new BillingActionError('Unknown plan.', 400);
    const account = accountId(issuer, subject);
    return serialize(pendingAccounts, account, async () => {
      const customer = await customerFor(account);
      if (plan.mode === 'subscription' && hasSubscription(account)) {
        throw new BillingActionError('A subscription already exists; use Manage billing to change it.', 409);
      }
      const saved = db.prepare('SELECT session, plan FROM billing_checkouts WHERE account = ?').get(account);
      if (saved) {
        const session = await stripe.checkout.sessions.retrieve(saved.session);
        if (!checkLive(session.livemode) || session.customer !== customer) throw new Error('Invalid checkout session.');
        const previous = savedPlan(saved, session);
        if (session.status === 'complete') {
          if (session.mode === 'payment') {
            fulfillPayment(session, account);
          } else if (!hasSubscription(account)) {
            throw new BillingActionError('Your subscription is being processed; refresh in a moment.', 409);
          }
        } else if (session.status === 'open' && session.expires_at > now()) {
          if (previous?.id === plan.id) {
            if (!checkoutUrl(session)) throw new Error('Invalid checkout session.');
            return session.url;
          }
          await stripe.checkout.sessions.expire(session.id);
        } else if (session.status !== 'expired' && session.status !== 'open') {
          throw new Error('Checkout session status is unavailable.');
        }
        db.prepare('DELETE FROM billing_checkouts WHERE account = ?').run(account);
      }
      const session = await stripe.checkout.sessions.create({
        customer, mode: plan.mode, line_items: [{price: plan.price, quantity: 1}],
        metadata: {orbit_account: account, orbit_plan: plan.id},
        success_url: config.returnUrl, cancel_url: config.returnUrl
      }, {idempotencyKey: `orbit-checkout-${account}-${plan.id}-${Math.floor(Date.now() / 3600000)}`});
      if (!checkLive(session.livemode) || typeof session.id !== 'string' || session.status !== 'open' ||
          session.customer !== customer || !checkoutUrl(session)) throw new Error('Invalid checkout session.');
      db.prepare('INSERT INTO billing_checkouts (account, session, plan) VALUES (?, ?, ?)')
        .run(account, session.id, plan.id);
      return session.url;
    });
  }

  async function portal(subject) {
    const account = accountId(issuer, subject);
    const saved = db.prepare('SELECT customer FROM billing_customers WHERE account = ?').get(account);
    if (!saved) throw new BillingActionError('No billing history exists for this account yet.', 404);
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
      if (!checkLive(subscription.livemode) || subscription.id !== subscriptionId ||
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
      let item;
      let plan;
      for (const entry of subscription.items.data) {
        const match = subscriptionPlans.find(candidate => candidate.price === entry.price?.id);
        if (match && (!plan || match.dailyLimit > plan.dailyLimit)) { item = entry; plan = match; }
      }
      if (item && subscription.status === 'active' && !Number.isSafeInteger(item.current_period_end)) {
        throw new Error('Subscription period is unavailable.');
      }
      const expiry = subscription.status === 'active' && subscription.collection_method === 'charge_automatically' &&
        !subscription.pause_collection && Number.isSafeInteger(item?.current_period_end)
        ? item.current_period_end : 0;
      db.prepare('INSERT INTO billing_subscriptions (subscription, account, expires_at, plan) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(subscription) DO UPDATE SET account = excluded.account, expires_at = excluded.expires_at, ' +
        'plan = excluded.plan').run(subscriptionId, account.account, expiry, plan?.id ?? null);
      if (['canceled', 'incomplete_expired', 'unpaid'].includes(subscription.status) && !hasSubscription(account.account)) {
        const pending = db.prepare('SELECT session, plan FROM billing_checkouts WHERE account = ?').get(account.account);
        if (pending && plansById.get(pending.plan)?.mode !== 'payment') {
          db.prepare('DELETE FROM billing_checkouts WHERE account = ?').run(account.account);
        }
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
      const checkout = db.prepare('SELECT session, plan FROM billing_checkouts WHERE account = ?').get(account);
      if (checkout) {
        const session = await stripe.checkout.sessions.retrieve(checkout.session);
        const plan = savedPlan(checkout, session);
        if (session.id !== checkout.session || !checkLive(session.livemode) || !plan ||
            session.mode !== plan.mode || session.customer !== customer.customer) {
          throw new Error('Invalid checkout session.');
        }
        if (!['open', 'expired', 'complete'].includes(session.status)) {
          throw new Error('Checkout session status is unavailable.');
        }
        if (session.mode === 'payment') {
          if (session.status === 'expired') {
            db.prepare('DELETE FROM billing_checkouts WHERE account = ?').run(account);
          } else fulfillPayment(session, account);
        } else if (session.status === 'complete') {
          if (typeof session.subscription !== 'string') throw new Error('Checkout subscription is unavailable.');
          ids.add(session.subscription);
        }
      }
      for (const id of ids) await reconcile(id, customer.customer);
    });
  }

  function verifyWebhook(rawBody, signature) {
    const event = stripe.webhooks.constructEvent(rawBody, signature, config.webhookSecret);
    if (!checkLive(event.livemode)) throw new Error('Stripe event mode does not match this gateway.');
    return event;
  }

  async function processWebhook(event) {
    const object = event.data?.object;
    let subscriptionId;
    if (event.type.startsWith('customer.subscription.')) subscriptionId = object?.id;
    else if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      if (object?.mode === 'payment') {
        if (typeof object.id !== 'string' || !/^cs_[A-Za-z0-9_]+$/.test(object.id)) throw new Error('Invalid session.');
        const session = await stripe.checkout.sessions.retrieve(object.id);
        if (session.id !== object.id) throw new Error('Invalid session.');
        const owner = db.prepare('SELECT account FROM billing_customers WHERE customer = ?').get(session.customer);
        if (owner) await serialize(pendingAccounts, owner.account, async () => fulfillPayment(session, owner.account));
        return;
      }
      subscriptionId = object?.subscription;
    } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
      subscriptionId = object?.parent?.subscription_details?.subscription ?? object?.subscription;
    } else return;
    if (subscriptionId) await reconcile(subscriptionId);
  }

  async function plans() {
    if (catalog && catalog.expires > Date.now()) return catalog.value;
    const value = await Promise.all(config.plans.map(async plan => {
      const price = await stripe.prices.retrieve(plan.price);
      if (price.id !== plan.price || !checkLive(price.livemode) || price.active === false ||
          !Number.isSafeInteger(price.unit_amount) || typeof price.currency !== 'string' ||
          (plan.mode === 'subscription') !== Boolean(price.recurring)) {
        throw new Error(`Stripe price for plan ${plan.id} is invalid.`);
      }
      return {id: plan.id, name: plan.name, description: plan.description, mode: plan.mode,
        ...(plan.mode === 'subscription' ? {dailyLimit: plan.dailyLimit} : {credits: plan.credits}),
        amount: price.unit_amount, currency: price.currency,
        interval: price.recurring?.interval ?? null, intervalCount: price.recurring?.interval_count ?? null};
    }));
    catalog = {value, expires: Date.now() + 600000};
    return value;
  }

  return {checkout, portal, reconcileAccount, verifyWebhook, processWebhook, plans};
}