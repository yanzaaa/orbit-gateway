import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

export function accountId(issuer, subject) {
  return createHash('sha256').update(JSON.stringify([issuer, subject])).digest('hex');
}

function addColumn(db, table, column, type) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

export function openUsageDatabase(filename) {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS usage ' +
    '(day TEXT NOT NULL, account TEXT NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY (day, account)); ' +
    'CREATE TABLE IF NOT EXISTS spending_reservations ' +
    '(day TEXT NOT NULL, account TEXT NOT NULL, microusd INTEGER NOT NULL, PRIMARY KEY (day, account)); ' +
    'CREATE TABLE IF NOT EXISTS entitlements ' +
    '(account TEXT PRIMARY KEY, expires_at INTEGER NOT NULL); ' +
    'CREATE TABLE IF NOT EXISTS billing_customers ' +
    '(account TEXT PRIMARY KEY, customer TEXT NOT NULL UNIQUE); ' +
    'CREATE TABLE IF NOT EXISTS billing_checkouts ' +
    '(account TEXT PRIMARY KEY, session TEXT NOT NULL UNIQUE); ' +
    'CREATE TABLE IF NOT EXISTS billing_subscriptions ' +
    '(subscription TEXT PRIMARY KEY, account TEXT NOT NULL, expires_at INTEGER NOT NULL); ' +
    'CREATE TABLE IF NOT EXISTS credits ' +
    '(account TEXT PRIMARY KEY, balance INTEGER NOT NULL CHECK (balance >= 0)); ' +
    'CREATE TABLE IF NOT EXISTS credit_grants ' +
    '(source TEXT PRIMARY KEY, account TEXT NOT NULL, credits INTEGER NOT NULL, created_at INTEGER NOT NULL)');
  addColumn(db, 'billing_checkouts', 'plan', 'TEXT');
  addColumn(db, 'billing_subscriptions', 'plan', 'TEXT');
  return db;
}

export function setPaidEntitlement(db, issuer, subject, expiresAt) {
  if (typeof issuer !== 'string' || !issuer || typeof subject !== 'string' ||
      !subject || subject.length > 512) throw new Error('Issuer and subject are required.');
  const account = accountId(issuer, subject);
  if (expiresAt === null) {
    db.prepare('DELETE FROM entitlements WHERE account = ?').run(account);
  } else {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) {
      throw new Error('Expiration must be a future Unix timestamp in seconds.');
    }
    db.prepare('INSERT INTO entitlements (account, expires_at) VALUES (?, ?) ' +
      'ON CONFLICT(account) DO UPDATE SET expires_at = excluded.expires_at').run(account, expiresAt);
  }
}

// Idempotently adds prepaid credits; returns false if this source was already granted.
export function grantCredits(db, account, source, credits, now = Date.now()) {
  if (typeof source !== 'string' || !source || !Number.isSafeInteger(credits) || credits < 1) {
    throw new Error('A credit source and positive credit amount are required.');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT 1 FROM credit_grants WHERE source = ?').get(source)) {
      db.exec('ROLLBACK');
      return false;
    }
    db.prepare('INSERT INTO credit_grants (source, account, credits, created_at) VALUES (?, ?, ?, ?)')
      .run(source, account, credits, Math.floor(now / 1000));
    db.prepare('INSERT INTO credits (account, balance) VALUES (?, ?) ' +
      'ON CONFLICT(account) DO UPDATE SET balance = balance + excluded.balance').run(account, credits);
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function accountState(db, config, account, now) {
  const seconds = Math.floor(now / 1000);
  const plans = new Map((config.plans || []).map(plan => [plan.id, plan]));
  let subscribed = false;
  let plan = null;
  let limit = config.userDailyLimit;
  const manual = db.prepare('SELECT expires_at FROM entitlements WHERE account = ?').get(account);
  if (manual?.expires_at > seconds) {
    subscribed = true;
    limit = Math.max(limit, config.paidDailyLimit);
  }
  for (const row of db.prepare('SELECT plan, expires_at FROM billing_subscriptions WHERE account = ? AND expires_at > ?')
    .all(account, seconds)) {
    subscribed = true;
    const known = plans.get(row.plan);
    const planLimit = known?.dailyLimit ?? config.paidDailyLimit;
    if (planLimit >= limit || !plan) {
      limit = Math.max(limit, planLimit);
      plan = known || plan;
    }
  }
  const credits = db.prepare('SELECT balance FROM credits WHERE account = ?').get(account)?.balance || 0;
  return {subscribed, plan, limit, credits, paidAccess: subscribed || credits > 0};
}

export function accountUsage(db, config, subject, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const account = accountId(config.issuer, subject);
  const state = accountState(db, config, account, now);
  const used = db.prepare('SELECT requests FROM usage WHERE day = ? AND account = ?').get(day, account)?.requests || 0;
  const result = {tier: state.paidAccess ? 'paid' : 'free', used, limit: state.limit, day,
    credits: state.credits, plan: state.plan ? {id: state.plan.id, name: state.plan.name} : null,
    subscribed: state.subscribed};
  if (config.budgets) {
    result.reservedMicrousd = db.prepare(
      'SELECT microusd FROM spending_reservations WHERE day = ? AND account = ?'
    ).get(day, account)?.microusd || 0;
    result.budgetMicrousd = state.paidAccess ? config.budgets.paid : config.budgets.user;
  }
  return result;
}

// Reserves one request. Uses the daily plan allowance first, then one prepaid credit.
// Returns a reservation to pass to releaseRequest on upstream failure, or null when refused.
export function reserveRequest(db, subject, config, now = Date.now(), requiresPaid = false, costMicrousd) {
  const day = new Date(now).toISOString().slice(0, 10);
  const account = accountId(config.issuer, subject);
  db.exec('BEGIN IMMEDIATE');
  try {
    const state = accountState(db, config, account, now);
    const read = db.prepare('SELECT requests FROM usage WHERE day = ? AND account = ?');
    const userCount = read.get(day, account)?.requests || 0;
    const globalCount = read.get(day, '*')?.requests || 0;
    let usedCredit = false;
    if ((requiresPaid && !state.subscribed) || userCount >= state.limit) {
      if (state.credits < 1) { db.exec('ROLLBACK'); return null; }
      usedCredit = true;
    }
    // The global limit is a pool for free accounts, so sign-up abuse cannot lock out paying customers.
    const free = !state.paidAccess;
    if (free && globalCount >= config.globalDailyLimit) { db.exec('ROLLBACK'); return null; }
    let reserved = 0;
    if (config.budgets) {
      if (!Number.isSafeInteger(costMicrousd) || costMicrousd < 1) {
        throw new Error('A valid model reservation cost is required.');
      }
      const readSpending = db.prepare('SELECT microusd FROM spending_reservations WHERE day = ? AND account = ?');
      const userCost = readSpending.get(day, account)?.microusd || 0;
      const globalCost = readSpending.get(day, '*')?.microusd || 0;
      const budget = state.paidAccess ? config.budgets.paid : config.budgets.user;
      if (costMicrousd > budget - userCost || costMicrousd > config.budgets.global - globalCost) {
        db.exec('ROLLBACK');
        return null;
      }
      const updateSpending = db.prepare('INSERT INTO spending_reservations (day, account, microusd) VALUES (?, ?, ?) ' +
        'ON CONFLICT(day, account) DO UPDATE SET microusd = microusd + excluded.microusd');
      updateSpending.run(day, account, costMicrousd);
      updateSpending.run(day, '*', costMicrousd);
      reserved = costMicrousd;
    }
    if (usedCredit) db.prepare('UPDATE credits SET balance = balance - 1 WHERE account = ?').run(account);
    const update = db.prepare('INSERT INTO usage (day, account, requests) VALUES (?, ?, 1) ' +
      'ON CONFLICT(day, account) DO UPDATE SET requests = requests + 1');
    update.run(day, account);
    if (free) update.run(day, '*');
    db.exec('COMMIT');
    return {day, account, usedCredit, free, microusd: reserved, limit: state.limit,
      packOnly: requiresPaid && !state.subscribed};
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Converts a measured model cost into credits (at least one) and charges everything beyond the one
// credit taken by reserveRequest: from the daily allowance first, then from prepaid credits.
// Also replaces the estimated spend reservation with the measured cost. Returns credits charged.
export function settleRequest(db, reservation, actualMicrousd, creditMicrousd = 1000) {
  if (!reservation) return 0;
  const actual = Number.isFinite(actualMicrousd) && actualMicrousd > 0 ? Math.ceil(actualMicrousd) : 0;
  const credits = Math.max(1, Math.ceil(actual / creditMicrousd));
  const extra = credits - 1;
  const {day, account, free = true, limit = 0, packOnly = false, microusd = 0} = reservation;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (extra > 0) {
      const used = db.prepare('SELECT requests FROM usage WHERE day = ? AND account = ?').get(day, account)?.requests || 0;
      const fromPack = packOnly ? extra : Math.max(0, used + extra - limit) - Math.max(0, used - limit);
      const usage = db.prepare('INSERT INTO usage (day, account, requests) VALUES (?, ?, ?) ' +
        'ON CONFLICT(day, account) DO UPDATE SET requests = requests + excluded.requests');
      usage.run(day, account, extra);
      if (free) usage.run(day, '*', extra);
      if (fromPack > 0) {
        db.prepare('UPDATE credits SET balance = MAX(balance - ?, 0) WHERE account = ?').run(fromPack, account);
      }
    }
    if (microusd) {
      const spending = db.prepare('UPDATE spending_reservations SET microusd = MAX(microusd + ?, 0) WHERE day = ? AND account = ?');
      spending.run(actual - microusd, day, account);
      spending.run(actual - microusd, day, '*');
    }
    db.exec('COMMIT');
    return credits;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function reserve(...args) {
  return reserveRequest(...args) !== null;
}

// Returns a reservation when the upstream model could not serve the request.
export function releaseRequest(db, reservation) {
  if (!reservation) return;
  const {day, account, usedCredit, free = true, microusd} = reservation;
  db.exec('BEGIN IMMEDIATE');
  try {
    const usage = db.prepare('UPDATE usage SET requests = MAX(requests - 1, 0) WHERE day = ? AND account = ?');
    usage.run(day, account);
    if (free) usage.run(day, '*');
    if (microusd) {
      const spending = db.prepare('UPDATE spending_reservations SET microusd = MAX(microusd - ?, 0) WHERE day = ? AND account = ?');
      spending.run(microusd, day, account);
      spending.run(microusd, day, '*');
    }
    if (usedCredit) {
      db.prepare('INSERT INTO credits (account, balance) VALUES (?, 1) ' +
        'ON CONFLICT(account) DO UPDATE SET balance = balance + 1').run(account);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}