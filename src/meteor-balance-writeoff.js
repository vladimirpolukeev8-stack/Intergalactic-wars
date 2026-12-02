/**
 * One-time Meteor balance write-off.
 *
 * Zeroes every Meteor wallet exactly once and keeps an auditable ledger row
 * with the previous balance, so the operation can be reviewed or restored.
 * The app_meta marker makes repeated Durable Object cold starts harmless.
 */
export const METEOR_BALANCE_WRITEOFF_KEY = "meteor_balance_writeoff_v1";

export function writeOffAllMeteorBalances(storage, { now = Date.now() } = {}) {
  if (!storage?.sql || typeof storage.transactionSync !== "function") {
    throw new TypeError("SQLite Durable Object storage with transactionSync is required");
  }
  if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError("Invalid write-off timestamp");

  const done = storage.sql.exec("SELECT value FROM app_meta WHERE key=?", METEOR_BALANCE_WRITEOFF_KEY).toArray()[0];
  if (done) {
    return { alreadyDone: true, accounts: 0, writtenOff: 0, completedAt: Number(done.value) || 0 };
  }

  let accounts = 0;
  let writtenOff = 0;
  storage.transactionSync(() => {
    const rows = storage.sql.exec("SELECT telegram_id,balance FROM meteor_wallets WHERE balance>0").toArray();
    for (const row of rows) {
      const balance = Number(row.balance) || 0;
      if (!(balance > 0)) continue;
      const userId = String(row.telegram_id);
      storage.sql.exec(
        "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?)",
        crypto.randomUUID(), userId, "writeoff", -balance, 0, "applied", "admin_writeoff",
        "writeoff:v1:" + userId, now,
        JSON.stringify({ previousBalance: balance, reason: "owner_requested_full_writeoff" })
      );
      storage.sql.exec("UPDATE meteor_wallets SET balance=0,updated_at=? WHERE telegram_id=?", now, userId);
      accounts += 1;
      writtenOff += balance;
    }
    storage.sql.exec(
      "INSERT INTO app_meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      METEOR_BALANCE_WRITEOFF_KEY, String(now)
    );
  });

  return { alreadyDone: false, accounts, writtenOff, completedAt: now };
}

export function meteorBalanceWriteoffStatus(storage) {
  if (!storage?.sql) return { completedAt: 0, walletsWithBalance: 0, writeoffEntries: 0 };
  const row = storage.sql.exec("SELECT value FROM app_meta WHERE key=?", METEOR_BALANCE_WRITEOFF_KEY).toArray()[0];
  return { completedAt: Number(row?.value) || 0, ...meteorWalletAudit(storage) };
}

/**
 * Aggregate, non-personal wallet counters used by /health to prove that the
 * one-time write-off left no positive balances behind.
 */
export function meteorWalletAudit(storage) {
  if (!storage?.sql) return { wallets: 0, walletsWithBalance: 0, balanceTotal: 0, writeoffEntries: 0 };
  const wallets = storage.sql.exec(
    "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN balance>0 THEN 1 ELSE 0 END),0) AS funded, COALESCE(SUM(balance),0) AS balance FROM meteor_wallets"
  ).toArray()[0] || {};
  const ledger = storage.sql.exec(
    "SELECT COUNT(*) AS entries FROM meteor_transactions WHERE kind='writeoff'"
  ).toArray()[0] || {};
  return {
    wallets: Number(wallets.total) || 0,
    walletsWithBalance: Number(wallets.funded) || 0,
    balanceTotal: Number(wallets.balance) || 0,
    writeoffEntries: Number(ledger.entries) || 0,
  };
}
