import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {accountId, accountUsage, grantCredits, openUsageDatabase, releaseRequest, reserve, reserveRequest,
  setPaidEntitlement} from './entitlements.mjs';

test('paid grants expire, never reset usage, and stay outside the free global pool', () => {
  const db = openUsageDatabase(':memory:');
  const config = {
    issuer: 'https://identity.example/', userDailyLimit: 1, paidDailyLimit: 3, globalDailyLimit: 2
  };
  const date = new Date(Date.now() + 86400000);
  const now = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 12);
  const expiresAt = Math.floor(now / 1000) + 60;
  try {
    assert.equal(reserve(db, 'alice', config, now), true);
    assert.equal(reserve(db, 'alice', config, now), false);
    setPaidEntitlement(db, config.issuer, 'alice', expiresAt);
    assert.deepEqual(accountUsage(db, config, 'alice', now), {
      tier: 'paid', used: 1, limit: 3, day: new Date(now).toISOString().slice(0, 10),
      credits: 0, plan: null, subscribed: true
    });

    assert.equal(reserve(db, 'alice', config, now), true);
    assert.equal(reserve(db, 'alice', config, now), true);
    assert.equal(reserve(db, 'alice', config, now), false);
    assert.equal(reserve(db, 'bob', config, now), true);
    assert.equal(reserve(db, 'carol', config, now), false);
    setPaidEntitlement(db, config.issuer, 'dave', expiresAt);
    assert.equal(reserve(db, 'dave', config, now), true);
    assert.equal(accountUsage(db, config, 'alice', expiresAt * 1000).tier, 'free');
    assert.equal(reserve(db, 'alice', config, expiresAt * 1000), false);
    setPaidEntitlement(db, config.issuer, 'alice', null);
    assert.equal(accountUsage(db, config, 'alice', now).tier, 'free');
    assert.throws(() => setPaidEntitlement(db, config.issuer, 'alice', 1), /future/);
    assert.throws(() => setPaidEntitlement(db, config.issuer, '', expiresAt), /subject/);
  } finally { db.close(); }
});

test('prepaid credits extend the daily allowance, are granted once and refunded on release', () => {
  const db = openUsageDatabase(':memory:');
  const config = {issuer: 'https://identity.example/', userDailyLimit: 1, paidDailyLimit: 5, globalDailyLimit: 100,
    plans: [{id: 'max', name: 'Max', mode: 'subscription', dailyLimit: 50}]};
  const now = Date.now();
  const account = accountId(config.issuer, 'alice');
  try {
    assert.ok(reserveRequest(db, 'alice', config, now));
    assert.equal(reserveRequest(db, 'alice', config, now), null);
    assert.equal(reserveRequest(db, 'alice', config, now, true), null);
    assert.equal(grantCredits(db, account, 'cs_1', 2, now), true);
    assert.equal(grantCredits(db, account, 'cs_1', 2, now), false);
    assert.equal(accountUsage(db, config, 'alice', now).tier, 'paid');
    const first = reserveRequest(db, 'alice', config, now, true);
    assert.equal(first.usedCredit, true);
    assert.equal(accountUsage(db, config, 'alice', now).credits, 1);
    releaseRequest(db, first);
    assert.equal(accountUsage(db, config, 'alice', now).credits, 2);
    assert.equal(accountUsage(db, config, 'alice', now).used, 1);
    assert.ok(reserveRequest(db, 'alice', config, now));
    assert.ok(reserveRequest(db, 'alice', config, now));
    assert.equal(reserveRequest(db, 'alice', config, now), null);
    assert.equal(accountUsage(db, config, 'alice', now).tier, 'free');
    db.prepare('INSERT INTO billing_subscriptions (subscription, account, expires_at, plan) VALUES (?, ?, ?, ?)')
      .run('sub_1', account, Math.floor(now / 1000) + 3600, 'max');
    assert.deepEqual(accountUsage(db, config, 'alice', now).plan, {id: 'max', name: 'Max'});
    assert.equal(accountUsage(db, config, 'alice', now).limit, 50);
    const subscribed = reserveRequest(db, 'alice', config, now, true);
    assert.equal(subscribed.usedCredit, false);
  } finally { db.close(); }
});

test('budget reservations survive tier changes and enforce per-account and global limits', () => {
  const db = openUsageDatabase(':memory:');
  const config = {
    issuer: 'https://identity.example/', userDailyLimit: 10, paidDailyLimit: 10, globalDailyLimit: 20,
    budgets: {user: 100, paid: 200, global: 250}
  };
  const now = Date.now();
  try {
    assert.throws(() => reserve(db, 'alice', config, now), /reservation cost/);
    assert.equal(reserve(db, 'alice', config, now, false, 60), true);
    assert.equal(reserve(db, 'alice', config, now, false, 41), false);
    assert.equal(accountUsage(db, config, 'alice', now).reservedMicrousd, 60);
    setPaidEntitlement(db, config.issuer, 'alice', Math.floor(now / 1000) + 3600);
    assert.equal(reserve(db, 'alice', config, now, true, 100), true);
    assert.equal(accountUsage(db, config, 'alice', now).reservedMicrousd, 160);
    assert.equal(reserve(db, 'bob', config, now, false, 90), true);
    assert.equal(reserve(db, 'charlie', config, now, false, 1), false);
    assert.equal(accountUsage(db, config, 'charlie', now).used, 0);
    assert.equal(reserve(db, 'charlie', config, now + 86400000, false, 1), true);
  } finally { db.close(); }
});

test('budget reservations survive a gateway restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-budget-test-'));
  const filename = path.join(root, 'usage.sqlite');
  const config = {
    issuer: 'https://identity.example/', userDailyLimit: 10, paidDailyLimit: 10, globalDailyLimit: 10,
    budgets: {user: 100, paid: 100, global: 100}
  };
  const now = Date.now();
  try {
    let db = openUsageDatabase(filename);
    try { assert.equal(reserve(db, 'alice', config, now, false, 60), true); }
    finally { db.close(); }
    db = openUsageDatabase(filename);
    try {
      assert.equal(accountUsage(db, config, 'alice', now).reservedMicrousd, 60);
      assert.equal(reserve(db, 'alice', config, now, false, 41), false);
    } finally { db.close(); }
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('operator CLI grants and revokes an entitlement using stdin', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbit-admin-test-'));
  const dbPath = path.join(root, 'usage.sqlite');
  const issuer = 'https://identity.example/';
  const admin = fileURLToPath(new URL('./entitlement-admin.mjs', import.meta.url));
  const env = {...process.env, ORBIT_DB_PATH: dbPath, ORBIT_ISSUER: issuer};
  const config = {issuer, userDailyLimit: 1, paidDailyLimit: 2};
  const invoke = (action, input) => spawnSync(process.execPath, [admin, action], {
    env, input: JSON.stringify(input), encoding: 'utf8'
  });
  try {
    assert.equal(invoke('grant', {subject: 'alice', expiresAt: Math.floor(Date.now() / 1000) + 3600}).status, 0);
    let db = openUsageDatabase(dbPath);
    try { assert.equal(accountUsage(db, config, 'alice').tier, 'paid'); }
    finally { db.close(); }
    assert.notEqual(invoke('grant', {subject: 'alice', expiresAt: 0}).status, 0);
    db = openUsageDatabase(dbPath);
    try { assert.equal(accountUsage(db, config, 'alice').tier, 'paid'); }
    finally { db.close(); }
    assert.equal(invoke('revoke', {subject: 'alice'}).status, 0);
    db = openUsageDatabase(dbPath);
    try { assert.equal(accountUsage(db, config, 'alice').tier, 'free'); }
    finally { db.close(); }
  } finally { await rm(root, {recursive: true, force: true}); }
});
