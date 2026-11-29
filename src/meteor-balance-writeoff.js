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
  if (!storage?.sql) return { completedAt: 0 };
  const row = storage.sql.exec("SELECT value FROM app_meta WHERE key=?", METEOR_BALANCE_WRITEOFF_KEY).toArray()[0];
  return { completedAt: Number(row?.value) || 0 };
}
