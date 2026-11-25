/**
 * Read-only access helpers for the production Meteor wallet.
 * These functions never credit/debit balances or create payment records.
 */
export function readMeteorWalletSnapshot(storage, telegramId, now = Date.now()) {
  if (!storage?.sql || typeof storage.sql.exec !== "function") {
    throw new TypeError("Durable Object SQL storage is required");
  }
  const id = String(telegramId ?? "");
  if (!/^[0-9]{1,24}$/.test(id) || !Number.isSafeInteger(now) || now <= 0) {
    throw new TypeError("Invalid Meteor wallet query");
  }

  storage.sql.exec(
    "INSERT OR IGNORE INTO meteor_wallets (telegram_id,balance,updated_at) VALUES (?,0,?)",
    id, now
  );
  const wallet = storage.sql.exec(
    "SELECT balance,updated_at FROM meteor_wallets WHERE telegram_id=?", id
  ).toArray()[0];
  const transactions = storage.sql.exec(
    "SELECT id,kind,amount,balance_after,status,provider,created_at FROM meteor_transactions WHERE telegram_id=? ORDER BY created_at DESC LIMIT 50",
    id
  ).toArray();

  return {
    currency: "METEOR",
    balance: Number(wallet?.balance) || 0,
    updatedAt: Number(wallet?.updated_at) || now,
    transactions,
  };
}
