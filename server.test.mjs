import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import {configFromEnv, createGateway} from './server.mjs';
import {accountId, grantCredits, openUsageDatabase, setPaidEntitlement} from './entitlements.mjs';

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test('requires explicit safe configuration', () => {
  assert.throws(() => configFromEnv({}), /ORBIT_DB_PATH is required/);
  const env = {
    ORBIT_ISSUER: 'https://identity.example/', ORBIT_AUDIENCE: 'orbit',
    ORBIT_JWKS_URL: 'https://identity.example/keys', ORBIT_UPSTREAM_URL: 'http://remote.example/v1',
    ORBIT_UPSTREAM_KEY: 'example', ORBIT_MODEL: 'model', ORBIT_DB_PATH: 'usage.db',
    ORBIT_USER_DAILY_LIMIT: '1', ORBIT_GLOBAL_DAILY_LIMIT: '2', ORBIT_MAX_OUTPUT_TOKENS: '128',
    ORBIT_CONCURRENCY: '1'
  };
  assert.throws(() => configFromEnv(env), /HTTPS or loopback/);
  env.ORBIT_UPSTREAM_URL = 'http://127.0.0.1:8080/v1';
  assert.equal(configFromEnv(env).issuer, 'https://identity.example/');
  assert.throws(() => configFromEnv({...env, ORBIT_USER_DAILY_BUDGET_MICROUSD: '100'}), /GLOBAL_DAILY_BUDGET/);
  const budgetEnv = {...env, ORBIT_USER_DAILY_BUDGET_MICROUSD: '100',
    ORBIT_GLOBAL_DAILY_BUDGET_MICROUSD: '250'};
  assert.throws(() => configFromEnv(budgetEnv), /reservationMicrousd/);
  assert.equal(configFromEnv({...budgetEnv, ORBIT_MODEL_RESERVATION_MICROUSD: '50'})
    .models.get('model').reservationMicrousd, 50);
  const {ORBIT_ISSUER, ORBIT_AUDIENCE, ORBIT_JWKS_URL, ...otherSettings} = env;
  const supabase = configFromEnv({...otherSettings, ORBIT_SUPABASE_URL: 'https://project.supabase.co'});
  assert.equal(supabase.issuer, 'https://project.supabase.co/auth/v1');
  assert.equal(supabase.audience, 'authenticated');
  assert.equal(supabase.jwks.href, 'https://project.supabase.co/auth/v1/.well-known/jwks.json');
  assert.throws(() => configFromEnv({...env, ORBIT_SUPABASE_URL: 'https://project.supabase.co'}), /either/);
  assert.throws(() => configFromEnv({...otherSettings, ORBIT_SUPABASE_URL: 'https://project.supabase.co/path'}), /origin/);
  env.ORBIT_GLOBAL_DAILY_LIMIT = '0';
  assert.throws(() => configFromEnv(env), /positive integer/);
});

test('budget reservations reject multimodal requests and stop forwarding at the limit', async () => {
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const key = {...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig'};
  const jwks = http.createServer((req, res) =>
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({keys: [key]})));
  let upstreamCount = 0;
  let upstreamFailure = false;
  const upstream = http.createServer((req, res) => {
    upstreamCount++;
    req.resume();
    req.on('end', () => res.writeHead(upstreamFailure ? 500 : 200, {'content-type': 'application/json'}).end('{}'));
  });
  let gateway;
  try {
    const jwksUrl = await listen(jwks);
    const upstreamUrl = await listen(upstream);
    const config = configFromEnv({
      ORBIT_ISSUER: 'https://identity.example/', ORBIT_AUDIENCE: 'orbit',
      ORBIT_JWKS_URL: `${jwksUrl}/keys`, ORBIT_DB_PATH: ':memory:',
      ORBIT_UPSTREAM_URL: `${upstreamUrl}/v1`, ORBIT_UPSTREAM_KEY: 'synthetic', ORBIT_MODEL: 'model',
      ORBIT_USER_DAILY_LIMIT: '5', ORBIT_GLOBAL_DAILY_LIMIT: '10', ORBIT_MAX_OUTPUT_TOKENS: '64',
      ORBIT_CONCURRENCY: '2', ORBIT_USER_DAILY_BUDGET_MICROUSD: '100',
      ORBIT_GLOBAL_DAILY_BUDGET_MICROUSD: '200', ORBIT_MODEL_RESERVATION_MICROUSD: '60'
    });
    const token = await new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('alice').setExpirationTime('5m')
      .sign(privateKey);
    gateway = createGateway(config);
    const origin = await listen(gateway);
    const health = await fetch(`${origin}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {ok: true});
    const complete = await fetch(`${origin}/billing/complete?session_id=cs_test`);
    assert.equal(complete.status, 200);
    assert.match(complete.headers.get('content-type'), /text\/html/);
    assert.match(complete.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(complete.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(await complete.text(), /Return to Orbit/);
    for (const [route, text] of [['/', /Orbit/], ['/legal/terms', /Terms of Service/],
      ['/legal/privacy', /Privacy/], ['/legal/refunds', /Refund/], ['/legal/acceptable-use', /Acceptable Use/]]) {
      const pageResponse = await fetch(`${origin}${route}`);
      assert.equal(pageResponse.status, 200, route);
      assert.match(await pageResponse.text(), text, route);
    }
    assert.equal((await fetch(`${origin}/.well-known/security.txt`)).status, 404);
    const headers = {authorization: `Bearer ${token}`, 'content-type': 'application/json'};
    const send = (messages, requestHeaders = headers) => fetch(`${origin}/v1/chat/completions`, {
      method: 'POST', headers: requestHeaders, body: JSON.stringify({model: 'model', messages})
    });
    assert.equal((await send([{role: 'user', content: [
      {type: 'image_url', image_url: {url: 'https://example.test/image.png'}}
    ]}])).status, 400);
    assert.equal((await send([{role: 'user', content: [{type: 'text', text: 'hello'}]}])).status, 200);
    assert.equal((await send([{role: 'user', content: 'hello'}])).status, 429);
    assert.equal(upstreamCount, 1);
    const account = await (await fetch(`${origin}/v1/account`, {headers})).json();
    assert.equal(account.reservedMicrousd, 60);
    assert.equal(account.budgetMicrousd, 100);
    const bobToken = await new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('bob').setExpirationTime('5m')
      .sign(privateKey);
    const bobHeaders = {...headers, authorization: `Bearer ${bobToken}`};
    upstreamFailure = true;
    assert.equal((await send([{role: 'user', content: 'hello'}], bobHeaders)).status, 502);
    const bob = await (await fetch(`${origin}/v1/account`, {headers: bobHeaders})).json();
    assert.equal(bob.used, 0);
    assert.equal(bob.reservedMicrousd, 60);
    assert.equal((await send([{role: 'user', content: 'hello'}], bobHeaders)).status, 429);
    assert.equal(upstreamCount, 2);
  } finally {
    if (gateway?.listening) await close(gateway);
    if (upstream.listening) await close(upstream);
    if (jwks.listening) await close(jwks);
  }
});

test('limits parallel requests per account and keeps the charge when a client hangs up', async () => {
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const key = {...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig'};
  const jwks = http.createServer((req, res) =>
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({keys: [key]})));
  const pending = [];
  let arrived;
  const upstream = http.createServer((req, res) => {
    req.resume();
    pending.push(res);
    arrived?.();
  });
  const nextArrival = () => new Promise(resolve => { arrived = resolve; });
  let gateway;
  try {
    const jwksUrl = await listen(jwks);
    const upstreamUrl = await listen(upstream);
    const config = configFromEnv({
      ORBIT_ISSUER: 'https://identity.example/', ORBIT_AUDIENCE: 'orbit',
      ORBIT_JWKS_URL: `${jwksUrl}/keys`, ORBIT_DB_PATH: ':memory:',
      ORBIT_UPSTREAM_URL: `${upstreamUrl}/v1`, ORBIT_UPSTREAM_KEY: 'synthetic', ORBIT_MODEL: 'model',
      ORBIT_USER_DAILY_LIMIT: '5', ORBIT_GLOBAL_DAILY_LIMIT: '10', ORBIT_MAX_OUTPUT_TOKENS: '64',
      ORBIT_CONCURRENCY: '4', ORBIT_USER_CONCURRENCY: '1'
    });
    const sign = subject => new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject(subject).setExpirationTime('5m')
      .sign(privateKey);
    const alice = {authorization: `Bearer ${await sign('alice')}`, 'content-type': 'application/json'};
    const bob = {authorization: `Bearer ${await sign('bob')}`, 'content-type': 'application/json'};
    gateway = createGateway(config);
    const origin = await listen(gateway);
    const body = JSON.stringify({model: 'model', messages: [{role: 'user', content: 'hi'}]});
    const controller = new AbortController();
    const arrival = nextArrival();
    const first = fetch(`${origin}/v1/chat/completions`, {method: 'POST', headers: alice, body,
      signal: controller.signal}).catch(() => null);
    await arrival;
    assert.equal((await fetch(`${origin}/v1/chat/completions`, {method: 'POST', headers: alice, body})).status, 429);
    const bobArrival = nextArrival();
    const bobRequest = fetch(`${origin}/v1/chat/completions`, {method: 'POST', headers: bob, body});
    await bobArrival;
    pending[1].writeHead(200, {'content-type': 'application/json'}).end('{}');
    assert.equal((await bobRequest).status, 200);
    const upstreamClosed = new Promise(resolve => pending[0].once('close', resolve));
    controller.abort();
    await first;
    await upstreamClosed;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal((await (await fetch(`${origin}/v1/account`, {headers: alice})).json()).used, 1);
    const again = nextArrival();
    const retry = fetch(`${origin}/v1/chat/completions`, {method: 'POST', headers: alice, body});
    await again;
    pending.at(-1).writeHead(200, {'content-type': 'application/json'}).end('{}');
    assert.equal((await retry).status, 200);
  } finally {
    for (const res of pending) res.destroy();
    if (gateway?.listening) await close(gateway);
    if (upstream.listening) { upstream.closeAllConnections(); await close(upstream); }
    if (jwks.listening) await close(jwks);
  }
});

test('Supabase authentication rejects anonymous and non-user tokens', async () => {
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const key = {...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig'};
  const jwks = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({keys: [key]}));
  });
  let gateway;
  try {
    const jwksUrl = await listen(jwks);
    const config = configFromEnv({
      ORBIT_SUPABASE_URL: 'https://project.supabase.co', ORBIT_DB_PATH: ':memory:',
      ORBIT_USER_DAILY_LIMIT: '1', ORBIT_GLOBAL_DAILY_LIMIT: '1', ORBIT_MAX_OUTPUT_TOKENS: '64',
      ORBIT_CONCURRENCY: '1', ORBIT_MODEL: 'model', ORBIT_UPSTREAM_KEY: 'synthetic',
      ORBIT_UPSTREAM_URL: 'http://127.0.0.1:1234/v1'
    });
    config.jwks = new URL(`${jwksUrl}/keys`);
    const token = claims => new SignJWT(claims).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('subject').setExpirationTime('5m')
      .sign(privateKey);
    gateway = createGateway(config);
    const origin = await listen(gateway);
    const check = async claims => fetch(`${origin}/v1/account`, {
      headers: {authorization: `Bearer ${await token(claims)}`}
    });
    assert.equal((await check({role: 'authenticated', is_anonymous: false})).status, 200);
    assert.equal((await check({role: 'authenticated', is_anonymous: true})).status, 401);
    assert.equal((await check({role: 'service_role'})).status, 401);
  } finally {
    if (gateway?.listening) await close(gateway);
    if (jwks.listening) await close(jwks);
  }
});

test('enforces only operator-managed entitlements, never claims supplied in a token', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'orbit-tier-test-'));
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const key = {...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig'};
  const jwks = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({keys: [key]}));
  });

  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(200, {'content-type': 'application/json'}).end('{}'));
  });
  let gateway;
  try {
    const jwksUrl = await listen(jwks);
    const upstreamUrl = await listen(upstream);
    const config = configFromEnv({
      ORBIT_ISSUER: 'https://identity.example/', ORBIT_AUDIENCE: 'orbit',
      ORBIT_JWKS_URL: `${jwksUrl}/keys`, ORBIT_UPSTREAM_URL: `${upstreamUrl}/v1`,
      ORBIT_UPSTREAM_KEY: 'synthetic', ORBIT_MODEL: 'test-model',
      ORBIT_DB_PATH: path.join(root, 'usage.sqlite'), ORBIT_USER_DAILY_LIMIT: '1',
      ORBIT_PAID_DAILY_LIMIT: '2', ORBIT_GLOBAL_DAILY_LIMIT: '3',
      ORBIT_MAX_OUTPUT_TOKENS: '64', ORBIT_CONCURRENCY: '2'
    });
    const token = await new SignJWT({tier: 'paid'}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('alice').setExpirationTime('5m')
      .sign(privateKey);
    gateway = createGateway(config);
    const origin = await listen(gateway);
    const headers = {authorization: `Bearer ${token}`};
    const status = async () => (await fetch(`${origin}/v1/account`, {headers})).json();
    const send = () => fetch(`${origin}/v1/chat/completions`, {
      method: 'POST', headers: {...headers, 'content-type': 'application/json'},
      body: JSON.stringify({model: 'test-model', messages: [{role: 'user', content: 'hello'}]})
    });
    assert.equal((await status()).tier, 'free');
    assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 429);
    const db = openUsageDatabase(config.dbPath);
    try { setPaidEntitlement(db, config.issuer, 'alice', Math.floor(Date.now() / 1000) + 3600); }
    finally { db.close(); }
    assert.equal((await status()).tier, 'paid');
    assert.equal((await status()).used, 1);
    assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 429);
  } finally {
    if (gateway?.listening) await close(gateway);
    if (upstream.listening) await close(upstream);
    if (jwks.listening) await close(jwks);
    await rm(root, {recursive: true, force: true});
  }
});

test('routes allowlisted models to distinct providers and enforces paid access', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'orbit-model-test-'));
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const key = {...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig'};
  const jwks = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({keys: [key]}));
  });
  const received = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({path: req.url, auth: req.headers.authorization,
      model: JSON.parse(Buffer.concat(chunks).toString()).model});
    res.writeHead(200, {'content-type': 'application/json'}).end('{}');
  });
  let gateway;
  try {
    const jwksUrl = await listen(jwks);
    const upstreamUrl = await listen(upstream);
    const env = {
      ORBIT_ISSUER: 'https://identity.example/', ORBIT_AUDIENCE: 'orbit',
      ORBIT_JWKS_URL: `${jwksUrl}/keys`, ORBIT_DB_PATH: path.join(root, 'usage.sqlite'),
      ORBIT_USER_DAILY_LIMIT: '5', ORBIT_PAID_DAILY_LIMIT: '5', ORBIT_GLOBAL_DAILY_LIMIT: '5',
      ORBIT_MAX_OUTPUT_TOKENS: '64', ORBIT_CONCURRENCY: '2', FREE_KEY: 'free-secret',
      BEDROCK_KEY: 'bedrock-secret', AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE1234567', AWS_SECRET_ACCESS_KEY: 'aws-secret',
      ORBIT_MODELS_JSON: JSON.stringify([
        {id: 'free', model: 'some/free-model', url: `${upstreamUrl}/router/v1`, keyEnv: 'FREE_KEY'},
        {id: 'ergo', model: 'us.amazon.ergo-1.0', url: `${upstreamUrl}/bedrock/openai/v1`,
          keyEnv: 'BEDROCK_KEY', paidOnly: true},
        {id: 'iam', model: 'openai.gpt-oss-120b-1:0', url: `${upstreamUrl}/iam/openai/v1`,
          auth: 'aws-sigv4', region: 'us-east-1'}
      ])
    };
    const config = configFromEnv(env);
    assert.throws(() => configFromEnv({...env, AWS_SECRET_ACCESS_KEY: ''}), /AWS_ACCESS_KEY_ID/);
    assert.ok(configFromEnv({...env, AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '',
      ORBIT_AWS_CREDENTIALS: 'instance'}).models.get('iam').aws);
    const noRegion = JSON.parse(env.ORBIT_MODELS_JSON);
    delete noRegion[2].region;
    assert.throws(() => configFromEnv({...env, ORBIT_MODELS_JSON: JSON.stringify(noRegion)}), /region/);
    const duplicate = JSON.parse(env.ORBIT_MODELS_JSON);
    duplicate[1].id = 'free';
    assert.throws(() => configFromEnv({...env, ORBIT_MODELS_JSON: JSON.stringify(duplicate)}), /unique/);
    assert.throws(() => configFromEnv({...env, BEDROCK_KEY: ''}), /BEDROCK_KEY/);
    const token = await new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('alice').setExpirationTime('5m')
      .sign(privateKey);
    gateway = createGateway(config);
    const origin = await listen(gateway);
    const headers = {authorization: `Bearer ${token}`};
    const list = async () => (await (await fetch(`${origin}/v1/models`, {headers})).json()).data.map(model => model.id);
    const send = model => fetch(`${origin}/v1/chat/completions`, {
      method: 'POST', headers: {...headers, 'content-type': 'application/json'},
      body: JSON.stringify({model, messages: [{role: 'user', content: 'hello'}]})
    });
    assert.deepEqual(await list(), ['free', 'iam']);
    assert.equal((await send('ergo')).status, 403);
    assert.equal((await send('free')).status, 200);
    const db = openUsageDatabase(config.dbPath);
    try { setPaidEntitlement(db, config.issuer, 'alice', Math.floor(Date.now() / 1000) + 3600); }
    finally { db.close(); }
    assert.deepEqual(await list(), ['free', 'ergo', 'iam']);
    assert.equal((await send('ergo')).status, 200);
    assert.equal((await send('iam')).status, 200);
    const iam = received.pop();
    assert.equal(iam.path, '/iam/openai/v1/chat/completions');
    assert.equal(iam.model, 'openai.gpt-oss-120b-1:0');
    assert.match(iam.auth, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE1234567\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.deepEqual(received, [
      {path: '/router/v1/chat/completions', auth: 'Bearer free-secret', model: 'some/free-model'},
      {path: '/bedrock/openai/v1/chat/completions', auth: 'Bearer bedrock-secret', model: 'us.amazon.ergo-1.0'}
    ]);
  } finally {
    if (gateway?.listening) await close(gateway);
    if (upstream.listening) await close(upstream);
    if (jwks.listening) await close(jwks);
    await rm(root, {recursive: true, force: true});
  }
});

test('authenticates, forwards safely and enforces durable per-user and global limits', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'orbit-gateway-test-'));
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const key = {...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig'};
  const jwks = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({keys: [key]}));
  });

  let upstreamCount = 0;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    upstreamCount++;
    assert.equal(req.headers.authorization, 'Bearer upstream-secret');
    assert.equal(body.max_tokens, 64);
    assert.equal(body.max_completion_tokens, undefined);
    if (body.stream) {
      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.end('data: {"choices":[]}\n\ndata: [DONE]\n\n');
    } else {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({choices: [{message: {content: 'mock reply'}}]}));
    }
  });
  let gateway;
  try {
    const jwksUrl = await listen(jwks);
    const upstreamUrl = await listen(upstream);
    const config = configFromEnv({
      ORBIT_ISSUER: 'https://identity.example/', ORBIT_AUDIENCE: 'orbit',
      ORBIT_JWKS_URL: `${jwksUrl}/keys`, ORBIT_UPSTREAM_URL: `${upstreamUrl}/v1`,
      ORBIT_UPSTREAM_KEY: 'upstream-secret', ORBIT_MODEL: 'test-model',
      ORBIT_DB_PATH: path.join(root, 'usage.sqlite'), ORBIT_USER_DAILY_LIMIT: '1',
      ORBIT_GLOBAL_DAILY_LIMIT: '2', ORBIT_MAX_OUTPUT_TOKENS: '64', ORBIT_CONCURRENCY: '2'
    });
    const token = (subject, issuer = config.issuer) => new SignJWT({})
      .setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(issuer).setAudience(config.audience).setSubject(subject).setExpirationTime('5m')
      .sign(privateKey);
    const alice = await token('alice');
    const bob = await token('bob');
    const badIssuer = await token('mallory', 'https://wrong.example/');
    const badAudience = await new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience('other-app').setSubject('mallory').setExpirationTime('5m')
      .sign(privateKey);
    const expired = await new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('mallory').setExpirationTime('1s ago')
      .sign(privateKey);
    const prompt = {model: 'test-model', messages: [{role: 'user', content: 'hello'}]};
    const send = (origin, credential, payload = prompt) => fetch(`${origin}/v1/chat/completions`, {
      method: 'POST', headers: {'authorization': `Bearer ${credential}`, 'content-type': 'application/json'},
      body: JSON.stringify(payload)
    });
    gateway = createGateway(config);
    let origin = await listen(gateway);
    assert.equal((await send(origin, badIssuer)).status, 401);
    assert.equal((await send(origin, badAudience)).status, 401);
    assert.equal((await send(origin, expired)).status, 401);
    assert.equal((await send(origin, alice, {...prompt, model: 'other'})).status, 400);
    assert.equal((await send(origin, alice, {...prompt, max_tokens: 65})).status, 400);
    assert.equal((await send(origin, alice, {...prompt, best_of: 10})).status, 400);
    assert.equal((await send(origin, alice, {...prompt, tools: [{type: 'web_search'}]})).status, 400);
    assert.equal((await send(origin, alice, {
      ...prompt, messages: [{role: 'user', content: 'a'.repeat(300 * 1024)}]
    })).status, 413);
    const models = await fetch(`${origin}/v1/models`, {headers: {authorization: `Bearer ${alice}`}});
    assert.deepEqual((await models.json()).data.map(model => model.id), ['test-model']);
    const first = await send(origin, alice, {...prompt, max_completion_tokens: 64});
    assert.equal(first.status, 200);
    assert.equal((await first.json()).choices[0].message.content, 'mock reply');
    assert.equal((await send(origin, alice)).status, 429);
    await close(gateway);
    gateway = createGateway(config);
    origin = await listen(gateway);
    assert.equal((await send(origin, alice)).status, 429);
    const stream = await send(origin, bob, {...prompt, stream: true});
    assert.equal(stream.status, 200);
    assert.match(await stream.text(), /\[DONE\]/);
    assert.equal((await send(origin, await token('third'))).status, 429);
    assert.equal(upstreamCount, 2);
  } finally {
    if (gateway?.listening) await close(gateway);
    if (upstream.listening) await close(upstream);
    if (jwks.listening) await close(jwks);
    await rm(root, {recursive: true, force: true});
  }
});

test('charges credits from measured token usage, allowance first and then prepaid credits', async () => {
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const key = {...await exportJWK(publicKey), kid: 'test-key', alg: 'RS256', use: 'sig'};
  const jwks = http.createServer((req, res) =>
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({keys: [key]})));
  const received = [];
  const upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    received.push(body);
    if (body.stream) {
      res.writeHead(200, {'content-type': 'text/event-stream'});
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
      res.end('data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":200,' +
        '"prompt_tokens_details":{"cached_tokens":500}}}\n\ndata: [DONE]\n\n');
    } else {
      res.writeHead(200, {'content-type': 'application/json'})
        .end('{"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50}}');
    }
  });
  const directory = await mkdtemp(path.join(tmpdir(), 'orbit-metering-'));
  let gateway;
  try {
    const jwksUrl = await listen(jwks);
    const upstreamUrl = await listen(upstream);
    const dbPath = path.join(directory, 'usage.db');
    const config = configFromEnv({
      ORBIT_ISSUER: 'https://identity.example/', ORBIT_AUDIENCE: 'orbit',
      ORBIT_JWKS_URL: `${jwksUrl}/keys`, ORBIT_DB_PATH: dbPath, ORBIT_UPSTREAM_KEY: 'synthetic',
      ORBIT_MODELS_JSON: JSON.stringify([{id: 'metered', model: 'upstream-model', url: `${upstreamUrl}/v1`,
        keyEnv: 'ORBIT_UPSTREAM_KEY', pricing: {input: 10, output: 100, cachedInput: 1}}]),
      ORBIT_USER_DAILY_LIMIT: '30', ORBIT_GLOBAL_DAILY_LIMIT: '1000', ORBIT_MAX_OUTPUT_TOKENS: '64',
      ORBIT_CONCURRENCY: '2', ORBIT_USER_DAILY_BUDGET_MICROUSD: '1000000',
      ORBIT_GLOBAL_DAILY_BUDGET_MICROUSD: '1000000'
    });
    const db = openUsageDatabase(dbPath);
    grantCredits(db, accountId(config.issuer, 'alice'), 'test-pack', 10);
    db.close();
    const token = await new SignJWT({}).setProtectedHeader({alg: 'RS256', kid: 'test-key'})
      .setIssuer(config.issuer).setAudience(config.audience).setSubject('alice').setExpirationTime('5m')
      .sign(privateKey);
    gateway = createGateway(config);
    const origin = await listen(gateway);
    const headers = {authorization: `Bearer ${token}`, 'content-type': 'application/json'};
    const models = await (await fetch(`${origin}/v1/models`, {headers})).json();
    assert.equal(models.data[0].orbit_typical_credits, 90);
    const send = stream => fetch(`${origin}/v1/chat/completions`, {method: 'POST', headers,
      body: JSON.stringify({model: 'metered', stream, messages: [{role: 'user', content: 'hello'}]})});
    const streamed = await send(true);
    assert.equal(streamed.status, 200);
    assert.match(await streamed.text(), /\[DONE\]/);
    assert.deepEqual(received[0].stream_options, {include_usage: true});
    // 500 uncached x 10 + 500 cached x 1 + 200 output x 100 = 25,500 micro-USD = 26 credits.
    let account = await (await fetch(`${origin}/v1/account`, {headers})).json();
    assert.equal(account.used, 26);
    assert.equal(account.credits, 10);
    assert.equal(account.reservedMicrousd, 25500);
    const plain = await send(false);
    assert.equal(plain.status, 200);
    await plain.text();
    // 100 x 10 + 50 x 100 = 6,000 micro-USD = 6 credits: 4 left in the allowance, 2 from the pack.
    account = await (await fetch(`${origin}/v1/account`, {headers})).json();
    assert.equal(account.used, 32);
    assert.equal(account.credits, 8);
    assert.equal(account.reservedMicrousd, 31500);
  } finally {
    if (gateway?.listening) await close(gateway);
    if (upstream.listening) await close(upstream);
    if (jwks.listening) await close(jwks);
    await rm(directory, {recursive: true, force: true});
  }
});