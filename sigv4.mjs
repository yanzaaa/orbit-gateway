import {createHash, createHmac} from 'node:crypto';

const sha256 = data => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function awsCredentialsFromEnv(env) {
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  const sessionToken = env.AWS_SESSION_TOKEN?.trim() || undefined;
  if (!accessKeyId || !/^[A-Z0-9]{16,128}$/.test(accessKeyId) ||
      !secretAccessKey || /[^\x21-\x7e]/.test(secretAccessKey) || secretAccessKey.length > 256 ||
      (sessionToken && /[^\x21-\x7e]/.test(sessionToken))) {
    throw new Error('AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are required for aws-sigv4 models.');
  }
  return {accessKeyId, secretAccessKey, sessionToken};
}

// EC2 instance role credentials via IMDSv2, cached and refreshed before they expire.
export function instanceCredentialProvider(fetchImpl = fetch, base = 'http://169.254.169.254') {
  let cached, pending;
  const get = async (url, init = {}) => {
    const response = await fetchImpl(`${base}${url}`, {...init, signal: AbortSignal.timeout(3000)});
    if (!response.ok) throw new Error('EC2 instance role credentials are unavailable.');
    return response.text();
  };
  const load = async () => {
    const token = await get('/latest/api/token', {method: 'PUT', headers: {'x-aws-ec2-metadata-token-ttl-seconds': '21600'}});
    const headers = {'x-aws-ec2-metadata-token': token};
    const role = (await get('/latest/meta-data/iam/security-credentials/', {headers})).split('\n')[0].trim();
    if (!/^[\w+=,.@-]{1,128}$/.test(role)) throw new Error('No EC2 instance role is attached.');
    let data;
    try { data = JSON.parse(await get(`/latest/meta-data/iam/security-credentials/${role}`, {headers})); }
    catch (error) { throw error.message.startsWith('EC2') ? error : new Error('EC2 instance role credentials are invalid.'); }
    const expiresAt = Date.parse(data?.Expiration);
    if (data?.Code !== 'Success' || typeof data.AccessKeyId !== 'string' || typeof data.SecretAccessKey !== 'string' ||
        typeof data.Token !== 'string' || !Number.isFinite(expiresAt)) {
      throw new Error('EC2 instance role credentials are invalid.');
    }
    return {accessKeyId: data.AccessKeyId, secretAccessKey: data.SecretAccessKey, sessionToken: data.Token, expiresAt};
  };
  return async (now = Date.now()) => {
    if (cached && cached.expiresAt - now > 5 * 60 * 1000) return cached;
    pending ??= load().then(credentials => (cached = credentials)).finally(() => { pending = undefined; });
    try { return await pending; }
    catch (error) {
      if (cached && cached.expiresAt > now) return cached;
      throw error;
    }
  };
}

export function awsCredentialProvider(env, fetchImpl) {
  if (env.ORBIT_AWS_CREDENTIALS !== undefined) {
    if (env.ORBIT_AWS_CREDENTIALS !== 'instance') throw new Error('ORBIT_AWS_CREDENTIALS must be "instance" when set.');
    return instanceCredentialProvider(fetchImpl);
  }
  const credentials = awsCredentialsFromEnv(env);
  return async () => credentials;
}

export function regionFromBedrockUrl(url) {
  return /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com$/.exec(url.hostname)?.[1];
}

// AWS Signature Version 4. Returns headers to send (including authorization).
export function signRequest({method, url, headers = {}, body = '', region, service, credentials, date = new Date()}) {
  const target = new URL(url);
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const all = {...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])),
    host: target.host, 'x-amz-date': amzDate};
  if (credentials.sessionToken) all['x-amz-security-token'] = credentials.sessionToken;
  const names = Object.keys(all).sort();
  const path = target.pathname.split('/').map(part => encode(encode(decodeURIComponent(part)))).join('/') || '/';
  const query = [...target.searchParams].map(([k, v]) => [encode(k), encode(v)])
    .sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)
    .map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [method.toUpperCase(), path, query, ...names.map(n => `${n}:${all[n].replace(/\s+/g, ' ')}`), '',
    names.join(';'), sha256(body)].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  delete all.host;
  all.authorization = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return all;
}
