import test from 'node:test';
import assert from 'node:assert/strict';
import {renderSite, siteConfigFromEnv} from './legal.mjs';

test('site config escapes operator details and validates contact settings', async () => {
  assert.throws(() => siteConfigFromEnv({ORBIT_SUPPORT_EMAIL: 'x"><script>@a.io'}), /email/);
  assert.throws(() => siteConfigFromEnv({ORBIT_DOWNLOAD_URL: 'http://example.com/orbit.exe'}), /HTTPS/);
  const site = siteConfigFromEnv({ORBIT_OPERATOR_NAME: '<b>Acme</b>', ORBIT_SUPPORT_EMAIL: 'help@orbit.example'});
  const terms = await renderSite('/legal/terms', site, {});
  assert.doesNotMatch(terms.body, /<b>Acme/);
  assert.match(terms.body, /&lt;b&gt;Acme/);
  assert.match(terms.body, /mailto:help@orbit\.example/);
  const security = await renderSite('/.well-known/security.txt', site, {});
  assert.match(security.body, /^Contact: mailto:help@orbit\.example\nExpires: /);
  assert.equal(await renderSite('/legal/missing', site, {}), null);
});

test('home page lists live plans and survives a catalog outage', async () => {
  const site = siteConfigFromEnv({});
  const plans = async () => [{id: 'pro', name: 'Pro', mode: 'subscription', amount: 1500, currency: 'usd',
    interval: 'month', dailyLimit: 300}];
  assert.match((await renderSite('/', site, {plans, freeDailyLimit: 50})).body, /Pro/);
  const down = await renderSite('/', site, {plans: async () => { throw new Error('down'); }, freeDailyLimit: 50});
  assert.equal(down.status, 200);
});
