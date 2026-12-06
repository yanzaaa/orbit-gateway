import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Stripe from 'stripe';
import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import {configFromEnv, createGateway} from './server.mjs';

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

test('test-mode billing verifies webhooks and reconciles authoritative subscriptions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-billing-test-'));
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const key = {...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig'};
  const jwks = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({keys: [key]}));
  });
  const webhooks = new Stripe('sk_test_example').webhooks;
  const secret = 'whsec_synthetic';
  let customers = 0;
  let sessions = 0;
  let retrievalFails = false;
  let session;
  let subscription = {
    id: 'sub_123', customer: 'cus_123', livemode: false, status: 'active',
    collection_method: 'charge_automatically', pause_collection: null,
    items: {has_more: false, data: [{price: {id: 'price_123'},
      current_period_end: Math.floor(Date.now() / 1000) + 3600}]}
  };
  const stripe = {
    webhooks,
    customers: {create: async () => { customers++; return {id: 'cus_123', livemode: false}; }},
    checkout: {sessions: {
      create: async params => {
        sessions++;
        assert.equal(params.line_items[0].price, 'price_123');
        session = {id: 'cs_123', customer: params.customer, livemode: false, mode: 'subscription', status: 'open',
          expires_at: Math.floor(Date.now() / 1000) + 1800, url: 'https://checkout.stripe.com/test'};
        return session;
      },
      retrieve: async () => {
        if (retrievalFails) throw new Error('Stripe unavailable');
        return session;
      }
    }},
    billingPortal: {sessions: {create: async () => ({url: 'https://billing.stripe.com/test'})}},
    subscriptions: {retrieve: async () => structuredClone(subscription)}
  };
  let gateway;
  try {
    const jwksUrl = await listen(jwks);
    const env = {
      ORBIT_ISSUER: 'https://identity.example/', ORBIT_AUDIENCE: 'orbit',
      ORBIT_JWKS_URL: `${jwksUrl}/keys`, ORBIT_DB_PATH: path.join(root, 'usage.sqlite'),
      ORBIT_USER_DAILY_LIMIT: '1', ORBIT_PAID_DAILY_LIMIT: '5', ORBIT_GLOBAL_DAILY_LIMIT: '10',
      ORBIT_MAX_OUTPUT_TOKENS: '64', ORBIT_CONCURRENCY: '2', ORBIT_MODEL: 'model',
      ORBIT_UPSTREAM_URL: 'http://127.0.0.1:1234/v1', ORBIT_UPSTREAM_KEY: 'synthetic',
      ORBIT_STRIPE_TEST_SECRET: 'sk_test_example', ORBIT_STRIPE_WEBHOOK_SECRET: secret,
      ORBIT_STRIPE_PRICE_ID: 'price_123', ORBIT_BILLING_RETURN_URL: 'https://example.test/account'
    };
    assert.throws(() => configFromEnv({...env, ORBIT_STRIPE_TEST_SECRET: 'sk_live_bad'}), /test credentials/);
    const config = configFromEnv(env);
    const token = await new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('alice').setExpirationTime('5m')
      .sign(privateKey);
    gateway = createGateway(config, {stripe});
    const origin = await listen(gateway);
    const headers = {authorization: `Bearer ${token}`};
    const post = (route, options = {}) => fetch(`${origin}${route}`, {method: 'POST', ...options});
    const status = async () => (await (await fetch(`${origin}/v1/account`, {headers})).json()).tier;
    assert.equal((await post('/v1/billing/checkout')).status, 401);
    assert.equal((await post('/v1/billing/reconcile')).status, 401);
    const otherToken = await new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('bob').setExpirationTime('5m')
      .sign(privateKey);
    const empty = await post('/v1/billing/reconcile', {headers: {authorization: `Bearer ${otherToken}`}});
    assert.equal(empty.status, 200);
    assert.equal((await empty.json()).tier, 'free');
    const checkout = await Promise.all([
      post('/v1/billing/checkout', {headers}), post('/v1/billing/checkout', {headers})
    ]);
    assert.deepEqual(checkout.map(result => result.status), [200, 200]);
    assert.equal(customers, 1);
    assert.equal(sessions, 1);
    assert.equal((await post('/v1/billing/portal', {headers})).status, 200);
    const event = {id: 'evt_123', livemode: false, type: 'customer.subscription.updated',
      data: {object: {id: 'sub_123'}}};
    const body = JSON.stringify(event);
    const signature = webhooks.generateTestHeaderString({payload: body, secret});
    const webhook = (payload, sig) => post('/v1/billing/webhook', {
      headers: {'stripe-signature': sig}, body: payload
    });
    assert.equal((await webhook(body, 't=1,v1=invalid')).status, 400);
    assert.equal(await status(), 'free');
    session.status = 'complete';
    session.subscription = 'sub_123';
    session.mode = 'payment';
    assert.equal((await post('/v1/billing/reconcile', {headers})).status, 502);
    session.mode = 'subscription';
    session.customer = 'cus_wrong';
    assert.equal((await post('/v1/billing/reconcile', {headers})).status, 502);
    session.customer = 'cus_123';
    subscription.customer = 'cus_wrong';
    assert.equal((await post('/v1/billing/reconcile', {headers})).status, 502);
    subscription.customer = 'cus_123';
    retrievalFails = true;
    assert.equal((await post('/v1/billing/reconcile', {headers})).status, 502);
    retrievalFails = false;
    assert.equal(await status(), 'free');
    const recovered = await post('/v1/billing/reconcile', {headers});
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).tier, 'paid');
    subscription.status = 'canceled';
    assert.equal((await post('/v1/billing/reconcile', {headers})).status, 200);
    assert.equal(await status(), 'free');
    subscription.status = 'active';
    assert.equal((await webhook(body, signature)).status, 200);
    assert.equal(await status(), 'paid');
    assert.equal((await post('/v1/billing/checkout', {headers})).status, 409);
    subscription.status = 'canceled';
    assert.equal((await webhook(body, signature)).status, 200);
    assert.equal(await status(), 'free');
    subscription = {...subscription, status: 'active', customer: 'cus_unknown'};
    assert.equal((await webhook(body, signature)).status, 200);
    assert.equal(await status(), 'free');
    const liveBody = JSON.stringify({...event, livemode: true});
    assert.equal((await webhook(liveBody, webhooks.generateTestHeaderString({payload: liveBody, secret}))).status, 400);
  } finally {
    if (gateway?.listening) await close(gateway);
    if (jwks.listening) await close(jwks);
    await rm(root, {recursive: true, force: true});
  }
});

test('plans support monthly subscriptions, one-time credit packs, and a public catalog', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-plans-test-'));
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const key = {...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig'};
  const jwks = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({keys: [key]}));
  });
  const webhooks = new Stripe('sk_test_example').webhooks;
  const secret = 'whsec_synthetic';
  const sessions = new Map();
  const expired = [];
  let created = 0;
  let priceCalls = 0;
  const prices = {
    price_pro: {id: 'price_pro', livemode: false, active: true, unit_amount: 1500, currency: 'usd',
      recurring: {interval: 'month', interval_count: 1}},
    price_max: {id: 'price_max', livemode: false, active: true, unit_amount: 4000, currency: 'usd',
      recurring: {interval: 'month', interval_count: 1}},
    price_pack: {id: 'price_pack', livemode: false, active: true, unit_amount: 2500, currency: 'usd', recurring: null}
  };
  const stripe = {
    webhooks,
    customers: {create: async () => ({id: 'cus_1', livemode: false})},
    prices: {retrieve: async id => { priceCalls++; return structuredClone(prices[id]); }},
    checkout: {sessions: {
      create: async params => {
        created++;
        const session = {id: `cs_${created}`, customer: params.customer, livemode: false, mode: params.mode,
          status: 'open', payment_status: 'unpaid', metadata: params.metadata,
          expires_at: Math.floor(Date.now() / 1000) + 1800, url: `https://checkout.stripe.com/${created}`};
        sessions.set(session.id, session);
        return structuredClone(session);
      },
      retrieve: async id => structuredClone(sessions.get(id)),
      expire: async id => { expired.push(id); sessions.get(id).status = 'expired'; return sessions.get(id); }
    }},
    billingPortal: {sessions: {create: async () => ({url: 'https://billing.stripe.com/test'})}},
    subscriptions: {retrieve: async () => ({id: 'sub_9', customer: 'cus_1', livemode: false, status: 'active',
      collection_method: 'charge_automatically', pause_collection: null,
      items: {has_more: false, data: [{price: {id: 'price_max'}, current_period_end: Math.floor(Date.now() / 1000) + 3600}]}})}
  };
  const plans = [
    {id: 'pro', name: 'Pro', mode: 'subscription', price: 'price_pro', dailyLimit: 200},
    {id: 'max', name: 'Max', mode: 'subscription', price: 'price_max', dailyLimit: 1000},
    {id: 'pack', name: 'Credit pack', mode: 'payment', price: 'price_pack', credits: 3}
  ];
  let gateway;
  try {
    const jwksUrl = await listen(jwks);
    const env = {
      ORBIT_ISSUER: 'https://identity.example/', ORBIT_AUDIENCE: 'orbit',
      ORBIT_JWKS_URL: `${jwksUrl}/keys`, ORBIT_DB_PATH: path.join(root, 'usage.sqlite'),
      ORBIT_USER_DAILY_LIMIT: '1', ORBIT_GLOBAL_DAILY_LIMIT: '100',
      ORBIT_MAX_OUTPUT_TOKENS: '64', ORBIT_CONCURRENCY: '2', ORBIT_MODEL: 'model',
      ORBIT_UPSTREAM_URL: 'http://127.0.0.1:1/v1', ORBIT_UPSTREAM_KEY: 'synthetic',
      ORBIT_STRIPE_SECRET_KEY: 'sk_test_example', ORBIT_STRIPE_WEBHOOK_SECRET: secret,
      ORBIT_PLANS_JSON: JSON.stringify(plans), ORBIT_BILLING_RETURN_URL: 'https://example.test/account'
    };
    assert.equal(configFromEnv({...env, ORBIT_STRIPE_SECRET_KEY: 'sk_live_abc'}).billing.live, true);
    assert.throws(() => configFromEnv({...env, ORBIT_PLANS_JSON: JSON.stringify([{...plans[2], credits: 0}])}),
      /dailyLimit|credits/);
    assert.throws(() => configFromEnv({...env, ORBIT_PLANS_JSON: JSON.stringify([plans[0], plans[0]])}), /unique/);
    const config = configFromEnv(env);
    gateway = createGateway(config, {stripe});
    const origin = await listen(gateway);
    const catalog = await (await fetch(`${origin}/v1/plans`)).json();
    assert.deepEqual(catalog.free, {dailyLimit: 1});
    assert.deepEqual(catalog.plans.map(plan => [plan.id, plan.amount, plan.interval]),
      [['pro', 1500, 'month'], ['max', 4000, 'month'], ['pack', 2500, null]]);
    await fetch(`${origin}/v1/plans`);
    assert.equal(priceCalls, 3);
    const token = await new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('alice').setExpirationTime('5m')
      .sign(privateKey);
    const headers = {authorization: `Bearer ${token}`, 'content-type': 'application/json'};
    const checkout = plan => fetch(`${origin}/v1/billing/checkout`, {method: 'POST', headers,
      body: JSON.stringify({plan})});
    const account = async () => (await fetch(`${origin}/v1/account`, {headers})).json();
    assert.equal((await checkout('nope')).status, 400);
    assert.equal((await checkout('pro')).status, 200);
    assert.equal((await checkout('pack')).status, 200);
    assert.deepEqual(expired, ['cs_1']);
    const pack = sessions.get('cs_2');
    assert.equal(pack.mode, 'payment');
    assert.deepEqual(pack.metadata.orbit_plan, 'pack');
    pack.status = 'complete';
    pack.payment_status = 'paid';
    const event = {id: 'evt_1', livemode: false, type: 'checkout.session.completed',
      data: {object: {id: 'cs_2', mode: 'payment'}}};
    const body = JSON.stringify(event);
    const sig = webhooks.generateTestHeaderString({payload: body, secret});
    for (let i = 0; i < 2; i++) {
      assert.equal((await fetch(`${origin}/v1/billing/webhook`, {method: 'POST',
        headers: {'stripe-signature': sig}, body})).status, 200);
    }
    let status = await account();
    assert.equal(status.credits, 3);
    assert.equal(status.tier, 'paid');
    assert.equal((await fetch(`${origin}/v1/billing/reconcile`, {method: 'POST', headers})).status, 200);
    assert.equal((await account()).credits, 3);
    assert.equal((await checkout('max')).status, 200);
    const max = sessions.get('cs_3');
    max.status = 'complete';
    max.payment_status = 'paid';
    max.subscription = 'sub_9';
    const refreshed = await (await fetch(`${origin}/v1/billing/reconcile`, {method: 'POST', headers})).json();
    assert.deepEqual(refreshed.plan, {id: 'max', name: 'Max'});
    assert.equal(refreshed.limit, 1000);
    assert.equal((await checkout('pro')).status, 409);
    assert.equal((await checkout('pack')).status, 200);
  } finally {
    if (gateway?.listening) await close(gateway);
    if (jwks.listening) await close(jwks);
    await rm(root, {recursive: true, force: true});
  }
});
