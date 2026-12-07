import http from 'node:http';
import {pathToFileURL} from 'node:url';
import {createRemoteJWKSet, jwtVerify} from 'jose';
import {accountUsage, openUsageDatabase, releaseRequest, reserveRequest, settleRequest} from './entitlements.mjs';
import {BillingActionError, billingConfigFromEnv, createBilling} from './billing.mjs';
import {awsCredentialProvider, regionFromBedrockUrl, signRequest} from './sigv4.mjs';
import {renderSite, siteConfigFromEnv, SITE_PATHS} from './legal.mjs';

const SITE_HEADERS = {
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'public, max-age=300'
};

const MAX_BODY_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const CHAT_FIELDS = new Set(['model', 'messages', 'stream', 'stream_options', 'max_tokens',
  'max_completion_tokens', 'n', 'temperature', 'top_p', 'stop', 'presence_penalty',
  'frequency_penalty', 'seed', 'tools', 'tool_choice', 'parallel_tool_calls',
  'response_format', 'reasoning_effort', 'logit_bias', 'logprobs', 'top_logprobs', 'user']);

function urlForService(value, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be a URL.`); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new Error(`${name} must be HTTPS or loopback HTTP, without credentials or query parameters.`);
  }
  return url;
}

function positiveInt(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > 1000000) {
    throw new Error(`${name} must be a positive integer no greater than 1000000.`);
  }
  return number;
}

function positiveMicrousd(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > 1000000000000) {
    throw new Error(`${name} must be a positive integer no greater than 1000000000000 micro-USD.`);
  }
  return number;
}

function validPricing(pricing) {
  const rate = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000;
  return pricing && typeof pricing === 'object' && !Array.isArray(pricing) &&
    rate(pricing.input) && rate(pricing.output) &&
    (pricing.cachedInput === undefined || rate(pricing.cachedInput)) &&
    Object.keys(pricing).every(key => ['input', 'output', 'cachedInput'].includes(key));
}

// Prices are USD per million tokens, which is the same number as micro-USD per token.
function estimateMicrousd(model, payloadBytes, outputTokens) {
  if (!model.pricing) return model.reservationMicrousd;
  return Math.max(1, Math.ceil(payloadBytes / 3 * model.pricing.input + outputTokens * model.pricing.output));
}

function usageMicrousd(pricing, usage) {
  const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
  const prompt = count(usage.prompt_tokens);
  const cached = Math.min(prompt, count(usage.prompt_tokens_details?.cached_tokens));
  return (prompt - cached) * pricing.input + cached * pricing.cachedInput +
    count(usage.completion_tokens) * pricing.output;
}

// Watches a proxied response for the provider's token usage report without altering it.
function createMeter(stream) {
  const decoder = new TextDecoder();
  const chunks = [];
  let buffer = '';
  let usage = null;
  const scan = line => {
    if (!line.startsWith('data:') || !line.includes('"usage"')) return;
    try {
      const parsed = JSON.parse(line.slice(5));
      if (parsed?.usage && typeof parsed.usage === 'object') usage = parsed.usage;
    } catch {}
  };
  return {
    total: 0,
    observe(value) {
      if (!stream) { chunks.push(value); return; }
      buffer += decoder.decode(value, {stream: true});
      const lines = buffer.split('\n');
      buffer = lines.pop();
      if (buffer.length > 1048576) buffer = '';
      lines.forEach(line => scan(line.trim()));
    },
    usage() {
      if (stream) { scan(buffer.trim()); buffer = ''; }
      else if (chunks.length) {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (parsed?.usage && typeof parsed.usage === 'object') usage = parsed.usage;
        } catch {}
        chunks.length = 0;
      }
      return usage;
    }
  };
}

export function typicalCredits(model, creditMicrousd = 1000) {
  if (!model.pricing) return null;
  return Math.max(1, Math.ceil((3000 * model.pricing.input + 600 * model.pricing.output) / creditMicrousd));
}

export function configFromEnv(env) {
  for (const name of ['ORBIT_DB_PATH']) {
    if (!env[name]?.trim()) throw new Error(`${name} is required.`);
  }
  let issuer, audience, jwks;
  if (env.ORBIT_SUPABASE_URL) {
    if (env.ORBIT_ISSUER || env.ORBIT_AUDIENCE || env.ORBIT_JWKS_URL) {
      throw new Error('Use either ORBIT_SUPABASE_URL or the explicit issuer, audience and JWKS settings.');
    }
    const project = urlForService(env.ORBIT_SUPABASE_URL, 'ORBIT_SUPABASE_URL');
    if (project.protocol !== 'https:' || project.pathname !== '/') {
      throw new Error('ORBIT_SUPABASE_URL must be an HTTPS project origin.');
    }
    issuer = `${project.origin}/auth/v1`;
    audience = 'authenticated';
    jwks = new URL(`${issuer}/.well-known/jwks.json`);
  } else {
    for (const name of ['ORBIT_ISSUER', 'ORBIT_AUDIENCE', 'ORBIT_JWKS_URL']) {
      if (!env[name]?.trim()) throw new Error(`${name} is required.`);
    }
    issuer = env.ORBIT_ISSUER.trim();
    audience = env.ORBIT_AUDIENCE;
    jwks = urlForService(env.ORBIT_JWKS_URL, 'ORBIT_JWKS_URL');
  }
  urlForService(issuer, 'ORBIT_ISSUER');
  let definitions;
  if (env.ORBIT_MODELS_JSON !== undefined) {
    try { definitions = JSON.parse(env.ORBIT_MODELS_JSON); }
    catch { throw new Error('ORBIT_MODELS_JSON must be valid JSON.'); }
    if (!Array.isArray(definitions) || !definitions.length || definitions.length > 100) {
      throw new Error('ORBIT_MODELS_JSON must contain 1â€“100 models.');
    }
  } else {
    for (const name of ['ORBIT_UPSTREAM_URL', 'ORBIT_UPSTREAM_KEY', 'ORBIT_MODEL']) {
      if (!env[name]?.trim()) throw new Error(`${name} is required.`);
    }
    definitions = [{id: env.ORBIT_MODEL, model: env.ORBIT_MODEL,
      url: env.ORBIT_UPSTREAM_URL, keyEnv: 'ORBIT_UPSTREAM_KEY',
      ...(env.ORBIT_MODEL_RESERVATION_MICROUSD === undefined ? {} :
        {reservationMicrousd: positiveMicrousd(env.ORBIT_MODEL_RESERVATION_MICROUSD, 'ORBIT_MODEL_RESERVATION_MICROUSD')})}];
  }
  const budgetNames = ['ORBIT_USER_DAILY_BUDGET_MICROUSD', 'ORBIT_GLOBAL_DAILY_BUDGET_MICROUSD',
    'ORBIT_PAID_DAILY_BUDGET_MICROUSD'];
  let budgets = null;
  if (budgetNames.some(name => env[name] !== undefined)) {
    const user = positiveMicrousd(env.ORBIT_USER_DAILY_BUDGET_MICROUSD, 'ORBIT_USER_DAILY_BUDGET_MICROUSD');
    budgets = {
      user,
      paid: env.ORBIT_PAID_DAILY_BUDGET_MICROUSD === undefined ? user :
        positiveMicrousd(env.ORBIT_PAID_DAILY_BUDGET_MICROUSD, 'ORBIT_PAID_DAILY_BUDGET_MICROUSD'),
      global: positiveMicrousd(env.ORBIT_GLOBAL_DAILY_BUDGET_MICROUSD, 'ORBIT_GLOBAL_DAILY_BUDGET_MICROUSD')
    };
  }
  const models = new Map();
  let awsCredentials;
  for (const definition of definitions) {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition) ||
        typeof definition.id !== 'string' || !definition.id.trim() || definition.id.length > 200 ||
        typeof definition.model !== 'string' || !definition.model.trim() || definition.model.length > 200 ||
        typeof definition.url !== 'string' ||
        (definition.auth !== undefined && definition.auth !== 'aws-sigv4') ||
        (definition.auth === 'aws-sigv4'
          ? definition.keyEnv !== undefined ||
            (definition.region !== undefined && (typeof definition.region !== 'string' || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(definition.region)))
          : typeof definition.keyEnv !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/.test(definition.keyEnv) ||
            definition.region !== undefined) ||
        (definition.paidOnly !== undefined && typeof definition.paidOnly !== 'boolean') ||
        (definition.reservationMicrousd !== undefined &&
          (!Number.isSafeInteger(definition.reservationMicrousd) || definition.reservationMicrousd < 1 ||
            definition.reservationMicrousd > 1000000000000)) ||
        (definition.pricing !== undefined && !validPricing(definition.pricing)) ||
        Object.keys(definition).some(key =>
          !['id', 'model', 'url', 'keyEnv', 'auth', 'region', 'paidOnly', 'reservationMicrousd', 'pricing'].includes(key))) {
      throw new Error('Each model needs a valid id, model, url, keyEnv (or auth "aws-sigv4" with optional region), optional paidOnly, reservationMicrousd, and pricing {input, output, cachedInput} in USD per million tokens.');
    }
    if (budgets && definition.reservationMicrousd === undefined && definition.pricing === undefined) {
      throw new Error('Each model needs pricing or reservationMicrousd when budgets are enabled.');
    }
    if (models.has(definition.id)) throw new Error('Model IDs must be unique.');
    const url = urlForService(definition.url, 'Model URL');
    let key, aws;
    if (definition.auth === 'aws-sigv4') {
      const region = definition.region ?? regionFromBedrockUrl(url);
      if (!region) throw new Error(`Model ${definition.id} needs a region for aws-sigv4.`);
      awsCredentials ??= awsCredentialProvider(env);
      aws = {region, service: 'bedrock', getCredentials: awsCredentials};
    } else {
      key = env[definition.keyEnv];
      if (typeof key !== 'string' || !key.trim() || key.length > 16384 || /[^\x21-\x7e]/.test(key)) {
        throw new Error(`A valid upstream key is required in ${definition.keyEnv}.`);
      }
    }
    models.set(definition.id, {id: definition.id, model: definition.model,
      target: new URL(`${url.href.replace(/\/$/, '')}/chat/completions`),
      key, aws, paidOnly: definition.paidOnly === true, reservationMicrousd: definition.reservationMicrousd,
      pricing: definition.pricing && {input: definition.pricing.input, output: definition.pricing.output,
        cachedInput: definition.pricing.cachedInput ?? definition.pricing.input}});
  }
  const creditMicrousd = env.ORBIT_CREDIT_MICROUSD === undefined
    ? 1000 : positiveMicrousd(env.ORBIT_CREDIT_MICROUSD, 'ORBIT_CREDIT_MICROUSD');
  const userDailyLimit = positiveInt(env.ORBIT_USER_DAILY_LIMIT, 'ORBIT_USER_DAILY_LIMIT');
  const billing = billingConfigFromEnv(env);
  return {
    issuer, jwks, audience, models, creditMicrousd, dbPath: env.ORBIT_DB_PATH,
    supabase: Boolean(env.ORBIT_SUPABASE_URL),
    userDailyLimit,
    paidDailyLimit: env.ORBIT_PAID_DAILY_LIMIT === undefined
      ? userDailyLimit : positiveInt(env.ORBIT_PAID_DAILY_LIMIT, 'ORBIT_PAID_DAILY_LIMIT'),
    globalDailyLimit: positiveInt(env.ORBIT_GLOBAL_DAILY_LIMIT, 'ORBIT_GLOBAL_DAILY_LIMIT'),
    maxOutputTokens: positiveInt(env.ORBIT_MAX_OUTPUT_TOKENS, 'ORBIT_MAX_OUTPUT_TOKENS'),
    concurrency: positiveInt(env.ORBIT_CONCURRENCY, 'ORBIT_CONCURRENCY'),
    userConcurrency: env.ORBIT_USER_CONCURRENCY === undefined
      ? 2 : positiveInt(env.ORBIT_USER_CONCURRENCY, 'ORBIT_USER_CONCURRENCY'),
    budgets,
    site: siteConfigFromEnv(env),
    billing, plans: billing?.plans || []
  };
}

function hasOnlyTextMessages(messages) {
  const allowedFields = new Set(['role', 'content', 'name', 'tool_calls', 'tool_call_id', 'function_call', 'refusal']);
  const isFunction = value => value && typeof value === 'object' && !Array.isArray(value) &&
    typeof value.name === 'string' && typeof value.arguments === 'string' &&
    Object.keys(value).every(key => key === 'name' || key === 'arguments');
  return messages.every(message => {
    if (!message || typeof message !== 'object' || Array.isArray(message) ||
        Object.keys(message).some(key => !allowedFields.has(key)) ||
        !['system', 'developer', 'user', 'assistant', 'tool', 'function'].includes(message.role) ||
        (message.name !== undefined && typeof message.name !== 'string') ||
        (message.tool_call_id !== undefined && typeof message.tool_call_id !== 'string') ||
        (message.refusal != null && typeof message.refusal !== 'string') ||
        (message.function_call != null && !isFunction(message.function_call)) ||
        (message.tool_calls !== undefined && (!Array.isArray(message.tool_calls) ||
          message.tool_calls.some(call => !call || typeof call !== 'object' || Array.isArray(call) ||
            call.type !== 'function' || typeof call.id !== 'string' || !isFunction(call.function) ||
            Object.keys(call).some(key => !['id', 'type', 'function'].includes(key)))))) return false;
    const content = message.content;
    if (content == null || typeof content === 'string') return true;
    return Array.isArray(content) && content.every(part =>
      part && typeof part === 'object' && !Array.isArray(part) &&
      part.type === 'text' && typeof part.text === 'string' &&
      Object.keys(part).every(key => key === 'type' || key === 'text'));
  });
}

function sendJson(res, status, message) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'});
  res.end(JSON.stringify({error: {message}}));
}

async function bodyBuffer(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('Request is too large.');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function bodyJson(req) {
  const body = await bodyBuffer(req);
  try { return JSON.parse(body.toString('utf8')); }
  catch { const error = new Error('Request must contain valid JSON.'); error.status = 400; throw error; }
}

export function createGateway(config, options = {}) {
  const db = openUsageDatabase(config.dbPath);
  const billing = config.billing ? createBilling(db, config.issuer, config.billing, options.stripe) : null;
  const jwks = createRemoteJWKSet(config.jwks, {timeoutDuration: 5000});
  let active = 0;
  const activeBySubject = new Map();
  const site = config.site || siteConfigFromEnv({});
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, {'content-type': 'application/json'}).end('{"ok":true}');
      return;
    }
    const sitePath = req.url?.split('?')[0];
    if ((req.method === 'GET' || req.method === 'HEAD') && SITE_PATHS.has(sitePath)) {
      const result = await renderSite(sitePath, site, {
        plans: billing ? () => billing.plans() : null, freeDailyLimit: config.userDailyLimit
      });
      if (!result) { sendJson(res, 404, 'Not found.'); return; }
      res.writeHead(result.status, {...SITE_HEADERS, 'content-type': result.type});
      res.end(req.method === 'HEAD' ? undefined : result.body);
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/plans') {
      try {
        const plans = billing ? await billing.plans() : [];
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({billing: Boolean(billing), live: Boolean(config.billing?.live),
          free: {dailyLimit: config.userDailyLimit}, plans}));
      } catch {
        console.error('Plan catalog could not be loaded.');
        sendJson(res, 502, 'Plans are temporarily unavailable.');
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/billing/webhook' && billing) {
      let raw;
      try { raw = await bodyBuffer(req); }
      catch (error) { sendJson(res, error.status || 400, error.message); return; }
      let event;
      try { event = billing.verifyWebhook(raw, req.headers['stripe-signature']); }
      catch { sendJson(res, 400, 'Invalid webhook signature.'); return; }
      try {
        await billing.processWebhook(event);
        res.writeHead(200, {'content-type': 'application/json'}).end('{"received":true}');
      } catch {
        console.error('Billing webhook reconciliation failed.');
        sendJson(res, 502, 'Billing event could not be processed.');
      }
      return;
    }
    const match = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9._-]{1,16384})$/);
    if (!match) { sendJson(res, 401, 'Authentication required.'); return; }
    let subject;
    try {
      const {payload} = await jwtVerify(match[1], jwks, {
        issuer: config.issuer, audience: config.audience,
        algorithms: ['RS256', 'ES256'], requiredClaims: ['sub', 'exp']
      });
      if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 512) throw new Error();
      if (config.supabase && (payload.role !== 'authenticated' || payload.is_anonymous === true)) throw new Error();
      subject = payload.sub;
    } catch { sendJson(res, 401, 'Invalid or expired authentication.'); return; }
    if (req.method === 'POST' && billing &&
        (req.url === '/v1/billing/checkout' || req.url === '/v1/billing/portal')) {
      try {
        let plan;
        if (req.url.endsWith('/checkout')) {
          const raw = await bodyBuffer(req);
          if (raw.length) {
            let input;
            try { input = JSON.parse(raw.toString('utf8')); } catch { input = null; }
            if (!input || typeof input !== 'object' || Array.isArray(input) ||
                (input.plan !== undefined && typeof input.plan !== 'string')) {
              throw new BillingActionError('Checkout body must be {"plan": "<id>"}.', 400);
            }
            plan = input.plan;
          }
        }
        const url = req.url.endsWith('/checkout') ? await billing.checkout(subject, plan) : await billing.portal(subject);
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({url}));
      } catch (error) {
        if (error instanceof BillingActionError || error.status === 413) {
          sendJson(res, error.status, error.message);
          return;
        }
        console.error('Billing session creation failed.');
        sendJson(res, 502, 'Billing session could not be created.');
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/billing/reconcile' && billing) {
      try {
        await billing.reconcileAccount(subject);
        const usage = accountUsage(db, config, subject);
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify(usage));
      } catch {
        console.error('Billing account reconciliation failed.');
        sendJson(res, 502, 'Billing status could not be refreshed.');
      }
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/account') {
      try {
        const usage = accountUsage(db, config, subject);
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify(usage));
      } catch {
        sendJson(res, 500, 'Account status is unavailable.');
      }
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      try {
        const tier = accountUsage(db, config, subject).tier;
        const models = [...config.models.values()].filter(model => !model.paidOnly || tier === 'paid');
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({object: 'list', data: models.map(model => ({
          id: model.id, object: 'model', owned_by: 'orbit',
          ...(model.pricing ? {orbit_typical_credits: typicalCredits(model, config.creditMicrousd)} : {})
        }))}));
      } catch {
        sendJson(res, 500, 'Model list is unavailable.');
      }
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      sendJson(res, 404, 'Not found.'); return;
    }
    const userActive = activeBySubject.get(subject) || 0;
    if (userActive >= config.userConcurrency) {
      sendJson(res, 429, 'Too many requests at once. Wait for a reply to finish.'); return;
    }
    if (active >= config.concurrency) { sendJson(res, 429, 'Gateway is busy.'); return; }
    active++;
    activeBySubject.set(subject, userActive + 1);
    let reservation = null;
    let clientGone = false;
    let estimate = 0;
    let metered = null;
    let meter = createMeter(false);
    const settle = () => {
      if (!reservation) return;
      const current = reservation;
      reservation = null;
      try {
        let actual = current.microusd;
        if (metered?.pricing) {
          const usage = meter.usage();
          actual = usage ? usageMicrousd(metered.pricing, usage)
            : estimate.input + Math.min(estimate.output, Math.ceil(meter.total / 4)) * metered.pricing.output;
        }
        settleRequest(db, current, actual, config.creditMicrousd);
      } catch { console.error('Usage settlement failed.'); }
    };
    try {
      const body = await bodyJson(req);
      const model = typeof body?.model === 'string' ? config.models.get(body.model) : undefined;
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          !model || !Array.isArray(body.messages) ||
          !body.messages.length || body.messages.length > 200 ||
          Object.keys(body).some(field => !CHAT_FIELDS.has(field)) ||
          (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > 128 ||
            body.tools.some(tool => !tool || tool.type !== 'function'))) ||
          (body.n !== undefined && body.n !== 1) ||
          (body.stream !== undefined && typeof body.stream !== 'boolean')) {
        sendJson(res, 400, 'Invalid request or unsupported model.'); return;
      }
      if (model.paidOnly && accountUsage(db, config, subject).tier !== 'paid') {
        sendJson(res, 403, 'This model requires a paid entitlement.'); return;
      }
      if (config.budgets && !hasOnlyTextMessages(body.messages)) {
        sendJson(res, 400, 'Only text messages are supported when budget reservations are enabled.'); return;
      }
      const output = body.max_tokens ?? body.max_completion_tokens ?? config.maxOutputTokens;
      if (!Number.isSafeInteger(output) || output < 1 || output > config.maxOutputTokens) {
        sendJson(res, 400, 'Invalid output token limit.'); return;
      }
      delete body.max_completion_tokens;
      body.max_tokens = output;
      body.model = model.model;
      if (body.stream && model.pricing) {
        const options = body.stream_options && typeof body.stream_options === 'object' && !Array.isArray(body.stream_options)
          ? body.stream_options : {};
        body.stream_options = {...options, include_usage: true};
      }
      const payload = JSON.stringify(body);
      const payloadBytes = Buffer.byteLength(payload);
      metered = model;
      meter = createMeter(body.stream === true);
      estimate = {input: model.pricing ? Math.ceil(payloadBytes / 3 * model.pricing.input) : 0, output};
      reservation = reserveRequest(db, subject, config, Date.now(), model.paidOnly,
        estimateMicrousd(model, payloadBytes, output));
      if (!reservation) {
        sendJson(res, 429, 'Daily limit reached. Upgrade or add credits to keep going.'); return;
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 120000);
      res.once('close', () => {
        if (!res.writableEnded) clientGone = true;
        controller.abort();
      });
      try {
        const headers = model.aws
          ? signRequest({method: 'POST', url: model.target, headers: {'content-type': 'application/json'},
            body: payload, region: model.aws.region, service: model.aws.service,
            credentials: await model.aws.getCredentials()})
          : {'authorization': `Bearer ${model.key}`, 'content-type': 'application/json'};
        const upstream = await fetch(model.target, {
          method: 'POST', redirect: 'error', signal: controller.signal, headers, body: payload
        });
        if (!upstream.ok || !upstream.body) {
          await upstream.body?.cancel();
          // Give back the request and credit on provider-side failures; keep the spend reservation as a guard.
          if (upstream.status >= 500 || upstream.status === 429) releaseRequest(db, {...reservation, microusd: 0});
          reservation = null;
          sendJson(res, 502, 'The model service could not complete the request.');
          return;
        }
        res.writeHead(200, {'content-type': body.stream ? 'text/event-stream; charset=utf-8' : 'application/json'});
        const reader = upstream.body.getReader();
        while (true) {
          const {done, value} = await reader.read();
          if (done) break;
          meter.total += value.byteLength;
          if (meter.total > MAX_RESPONSE_BYTES) throw new Error('Response limit exceeded.');
          if (model.pricing) meter.observe(value);
          if (!res.write(value)) await new Promise((resolve, reject) => {
            const closed = () => { res.off('drain', drained); reject(new Error('Client disconnected.')); };
            const drained = () => { res.off('close', closed); resolve(); };
            res.once('drain', drained);
            res.once('close', closed);
          });
        }
        res.end();
        settle();
      } finally { clearTimeout(timeout); }
    } catch (error) {
      // A client that hangs up has already cost upstream tokens, so only gateway or provider failures are refunded.
      if (reservation && !res.headersSent && !clientGone) {
        try { releaseRequest(db, {...reservation, microusd: 0}); } catch { console.error('Reservation release failed.'); }
      } else settle();
      sendJson(res, error.status || 502, error.status ? error.message : 'Gateway request failed.');
    } finally {
      active--;
      const remaining = (activeBySubject.get(subject) || 1) - 1;
      if (remaining > 0) activeBySubject.set(subject, remaining); else activeBySubject.delete(subject);
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.on('close', () => db.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = configFromEnv(process.env);
    const port = positiveInt(process.env.ORBIT_PORT || process.env.PORT || '8787', 'ORBIT_PORT');
    if (port > 65535) throw new Error('ORBIT_PORT must be at most 65535.');
    const host = process.env.ORBIT_HOST || '127.0.0.1';
    if (!['127.0.0.1', '0.0.0.0', '::'].includes(host)) {
      throw new Error('ORBIT_HOST must be 127.0.0.1, 0.0.0.0 or ::.');
    }
    createGateway(config).listen(port, host, () => {
      console.log(`Orbit gateway listening on ${host}:${port}`);
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
