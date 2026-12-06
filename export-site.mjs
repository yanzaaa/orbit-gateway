// Renders the public site to static files for hosting outside the gateway (for example Netlify).
// Usage: node gateway/export-site.mjs <site.config.json> <outDir>
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {renderSite, siteConfigFromEnv, orbitMark, VERIFY_SCRIPT} from './legal.mjs';

const [configPath, outDir] = process.argv.slice(2);
if (!configPath || !outDir) {
  console.error('Usage: node gateway/export-site.mjs <site.config.json> <outDir>');
  process.exit(2);
}
const config = JSON.parse(await readFile(configPath, 'utf8'));
const site = siteConfigFromEnv({
  ORBIT_OPERATOR_NAME: config.operatorName, ORBIT_SUPPORT_EMAIL: config.supportEmail,
  ORBIT_LEGAL_JURISDICTION: config.jurisdiction, ORBIT_DOWNLOAD_URL: config.downloadUrl,
  ORBIT_SUPPORT_URL: config.supportUrl, ORBIT_SUPPORT_FORM: config.supportUrl ? '1' : undefined,
  ORBIT_CAPTCHA_SITE_KEY: config.captchaSiteKey, ORBIT_SOURCE_URL: config.sourceUrl
});
const plans = Array.isArray(config.plans) ? config.plans : [];
const context = {plans: async () => plans, freeDailyLimit: config.freeDailyLimit ?? 50};

const pages = {'/': 'index.html', '/legal/terms': 'legal/terms/index.html', '/legal/privacy': 'legal/privacy/index.html',
  '/legal/refunds': 'legal/refunds/index.html', '/legal/acceptable-use': 'legal/acceptable-use/index.html',
  '/support': 'support/index.html', '/support/sent': 'support/sent/index.html', '/verify': 'verify/index.html',
  '/.well-known/security.txt': '.well-known/security.txt'};

async function write(relative, body) {
  const target = path.join(outDir, relative);
  await mkdir(path.dirname(target), {recursive: true});
  await writeFile(target, body);
}

for (const [route, file] of Object.entries(pages)) {
  const result = await renderSite(route, site, context);
  if (result) await write(file, result.body);
}
await write('orbit-mark.svg', orbitMark());
if (site.captchaSiteKey) await write('verify.js', VERIFY_SCRIPT);
// Turnstile needs its script and frame on /verify; every other page runs no script.
const turnstile = site.captchaSiteKey
  ? "; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com" : '';
await write('_redirects', '/legal /legal/terms 301\n');
await write('_headers', `/*
  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'${turnstile}
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Strict-Transport-Security: max-age=31536000; includeSubDomains
`);
console.log(`Exported site to ${outDir}`);
