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
