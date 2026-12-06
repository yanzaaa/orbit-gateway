import {openUsageDatabase, setPaidEntitlement} from './entitlements.mjs';

async function main() {
  const action = process.argv[2];
  if (!['grant', 'revoke'].includes(action) || !process.env.ORBIT_DB_PATH || !process.env.ORBIT_ISSUER) {
    throw new Error('Specify grant or revoke, ORBIT_DB_PATH and ORBIT_ISSUER.');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 4096) throw new Error('Input is too large.');
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Input must be JSON.'); }
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      typeof input.subject !== 'string' ||
      (action === 'grant' && !Number.isSafeInteger(input.expiresAt))) {
    throw new Error('Input must contain a subject and, for grant, an expiresAt Unix timestamp in seconds.');
  }
  const db = openUsageDatabase(process.env.ORBIT_DB_PATH);
  try {
    setPaidEntitlement(db, process.env.ORBIT_ISSUER, input.subject,
      action === 'grant' ? input.expiresAt : null);
  } finally { db.close(); }
  console.log(`Paid entitlement ${action === 'grant' ? 'granted' : 'revoked'}.`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
