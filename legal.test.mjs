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

test('support form renders only in the static export, and the support URL becomes the contact', async () => {
  assert.throws(() => siteConfigFromEnv({ORBIT_SUPPORT_URL: 'http://orbit.example/support'}), /HTTPS/);
  const gateway = siteConfigFromEnv({ORBIT_SUPPORT_URL: 'https://orbit.example/support'});
  assert.equal(await renderSite('/support', gateway, {}), null);
  const refunds = (await renderSite('/legal/refunds', gateway, {})).body;
  assert.match(refunds, /href="https:\/\/orbit\.example\/support">the Orbit support form/);
  assert.match((await renderSite('/.well-known/security.txt', gateway, {})).body, /Contact: https:\/\/orbit\.example\/support/);
  const exported = siteConfigFromEnv({ORBIT_SUPPORT_URL: 'https://orbit.example/support', ORBIT_SUPPORT_FORM: '1'});
  const form = (await renderSite('/support', exported, {})).body;
  assert.match(form, /data-netlify="true"/);
  assert.match(form, /netlify-honeypot="company"/);
  assert.match(form, /aria-current="page">Support/);
});

test('footer links to the source code only when a valid HTTPS source URL is set', async () => {
  assert.throws(() => siteConfigFromEnv({ORBIT_SOURCE_URL: 'http://github.example/orbit'}), /HTTPS/);
  const withSource = siteConfigFromEnv({ORBIT_SOURCE_URL: 'https://github.example/orbit'});
  assert.match((await renderSite('/legal/terms', withSource, {})).body, /MIT License\. <a href="https:\/\/github\.example\/orbit">View the source code/);
  assert.doesNotMatch((await renderSite('/legal/terms', siteConfigFromEnv({}), {})).body, /View the source code/);
});
test('verification page renders only with a valid Turnstile site key', async () => {
  assert.throws(() => siteConfigFromEnv({ORBIT_CAPTCHA_SITE_KEY: 'bad"key'}), /Turnstile/);
  assert.equal(await renderSite('/verify', siteConfigFromEnv({}), {}), null);
  const page = (await renderSite('/verify', siteConfigFromEnv({ORBIT_CAPTCHA_SITE_KEY: '0x4AAAAAAAsynthetic'}), {})).body;
  assert.match(page, /data-sitekey="0x4AAAAAAAsynthetic"/);
  assert.match(page, /src="\/verify\.js"/);
});