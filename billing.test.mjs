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
