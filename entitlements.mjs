import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

export function accountId(issuer, subject) {
  return createHash('sha256').update(JSON.stringify([issuer, subject])).digest('hex');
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
    '(subscription TEXT PRIMARY KEY, account TEXT NOT NULL, expires_at INTEGER NOT NULL)');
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

function tierForAccount(db, account, now) {
  const entitlement = db.prepare('SELECT expires_at FROM entitlements WHERE account = ?').get(account);
  const billing = db.prepare('SELECT MAX(expires_at) AS expires_at FROM billing_subscriptions WHERE account = ?').get(account);
  return Math.max(entitlement?.expires_at || 0, billing?.expires_at || 0) > Math.floor(now / 1000)
    ? 'paid' : 'free';
}

export function accountUsage(db, config, subject, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  const account = accountId(config.issuer, subject);
  const tier = tierForAccount(db, account, now);
  const used = db.prepare('SELECT requests FROM usage WHERE day = ? AND account = ?').get(day, account)?.requests || 0;
  const result = {tier, used, limit: tier === 'paid' ? config.paidDailyLimit : config.userDailyLimit, day};
  if (config.budgets) {
    result.reservedMicrousd = db.prepare(
      'SELECT microusd FROM spending_reservations WHERE day = ? AND account = ?'
    ).get(day, account)?.microusd || 0;
    result.budgetMicrousd = tier === 'paid' ? config.budgets.paid : config.budgets.user;
  }
  return result;
}

export function reserve(db, subject, config, now = Date.now(), requiresPaid = false, costMicrousd) {
  const day = new Date(now).toISOString().slice(0, 10);
  const account = accountId(config.issuer, subject);
  db.exec('BEGIN IMMEDIATE');
  try {
    const tier = tierForAccount(db, account, now);
    const limit = tier === 'paid' ? config.paidDailyLimit : config.userDailyLimit;
    const read = db.prepare('SELECT requests FROM usage WHERE day = ? AND account = ?');
    const userCount = read.get(day, account)?.requests || 0;
    const globalCount = read.get(day, '*')?.requests || 0;
    if ((requiresPaid && tier !== 'paid') || userCount >= limit || globalCount >= config.globalDailyLimit) {
      db.exec('ROLLBACK');
      return false;
    }
    if (config.budgets) {
      if (!Number.isSafeInteger(costMicrousd) || costMicrousd < 1) {
        throw new Error('A valid model reservation cost is required.');
      }
      const readSpending = db.prepare('SELECT microusd FROM spending_reservations WHERE day = ? AND account = ?');
      const userCost = readSpending.get(day, account)?.microusd || 0;
      const globalCost = readSpending.get(day, '*')?.microusd || 0;
      const budget = tier === 'paid' ? config.budgets.paid : config.budgets.user;
      if (costMicrousd > budget - userCost || costMicrousd > config.budgets.global - globalCost) {
        db.exec('ROLLBACK');
        return false;
      }
      const updateSpending = db.prepare('INSERT INTO spending_reservations (day, account, microusd) VALUES (?, ?, ?) ' +
        'ON CONFLICT(day, account) DO UPDATE SET microusd = microusd + excluded.microusd');
      updateSpending.run(day, account, costMicrousd);
      updateSpending.run(day, '*', costMicrousd);
    }
    const update = db.prepare('INSERT INTO usage (day, account, requests) VALUES (?, ?, 1) ' +
      'ON CONFLICT(day, account) DO UPDATE SET requests = requests + 1');
    update.run(day, account);
    update.run(day, '*');
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
