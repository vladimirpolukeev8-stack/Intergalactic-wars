/**
 * Persistent, isolated Telegram Stars test ledger.
 *
 * Uses dedicated meteor_test_* tables in the AccountStore Durable Object.
 * These records are not production orders, do not touch meteor_wallets or
 * meteor_transactions, and accept only TEST_ONLY invoice payloads.
 */
import { normalizeMeteorStarsSuccessfulPayment } from "./meteor-stars-validation.js";

export function initializeMeteorStarsTestLedger(storage) {
  const sql = storage.sql;
  sql.exec(
    "CREATE TABLE IF NOT EXISTS meteor_test_orders (" +
    "order_id TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, pack_id TEXT NOT NULL, " +
    "stars_amount INTEGER NOT NULL CHECK(stars_amount > 0), meteors INTEGER NOT NULL CHECK(meteors > 0), " +
    "payload TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','settled')), " +
    "created_at INTEGER NOT NULL, settled_at INTEGER)"
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS meteor_test_wallets (" +
    "telegram_id TEXT PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0 CHECK(balance >= 0), updated_at INTEGER NOT NULL)"
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS meteor_test_transactions (" +
    "transaction_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, telegram_id TEXT NOT NULL, " +
    "provider TEXT NOT NULL CHECK(provider = 'telegram_stars_test'), provider_charge_id TEXT NOT NULL UNIQUE, " +
    "stars_amount INTEGER NOT NULL, meteors INTEGER NOT NULL, balance_after INTEGER NOT NULL, " +
    "created_at INTEGER NOT NULL, details_json TEXT NOT NULL DEFAULT '{}')"
  );
  sql.exec("CREATE INDEX IF NOT EXISTS meteor_test_orders_user_idx ON meteor_test_orders(telegram_id,created_at DESC)");
  sql.exec("CREATE INDEX IF NOT EXISTS meteor_test_transactions_user_idx ON meteor_test_transactions(telegram_id,created_at DESC)");
}

function requireTestStorage(storage) {
  if (!storage?.sql || typeof storage.transactionSync !== "function") {
    throw new TypeError("SQLite Durable Object storage with transactionSync is required");
  }
}

export function createMeteorStarsTestOrder(storage, fixture, now = Date.now()) {
  requireTestStorage(storage);
  const telegramId = String(fixture?.telegramId ?? "");
  const packId = String(fixture?.packId ?? "");
  const starsAmount = fixture?.starsAmount;
  const meteors = fixture?.meteors;
  if (!/^[0-9]{1,24}$/.test(telegramId) ||
      !/^[a-z0-9_-]{1,48}$/.test(packId) ||
      !Number.isSafeInteger(starsAmount) || starsAmount <= 0 ||
      !Number.isSafeInteger(meteors) || meteors <= 0 ||
      !Number.isSafeInteger(now) || now <= 0) {
    throw new TypeError("Invalid test order fixture");
  }
  const orderId = crypto.randomUUID();
  const payload = "TEST_ONLY:meteor:" + orderId;
  storage.transactionSync(() => {
    storage.sql.exec(
      "INSERT INTO meteor_test_orders (order_id,telegram_id,pack_id,stars_amount,meteors,payload,status,created_at) VALUES (?,?,?,?,?,?,?,?)",
      orderId, telegramId, packId, starsAmount, meteors, payload, "pending", now
    );
  });
  return { orderId, telegramId, packId, starsAmount, meteors, payload, status: "pending", createdAt: now };
}

export function settleMeteorStarsTestPayment(storage, orderId, message, now = Date.now()) {
  requireTestStorage(storage);
  if (typeof orderId !== "string" || orderId.length > 64) {
    return { ok: false, reason: "invalid_order_id" };
  }
  if (!Number.isSafeInteger(now) || now <= 0) {
    return { ok: false, reason: "invalid_settlement_timestamp" };
  }
  return storage.transactionSync(() => {
    const order = storage.sql.exec(
      "SELECT order_id,telegram_id,pack_id,stars_amount,meteors,payload,status FROM meteor_test_orders WHERE order_id=?",
      orderId
    ).toArray()[0];
    if (!order) return { ok: false, reason: "order_not_found" };

    const normalized = normalizeMeteorStarsSuccessfulPayment(message, {
      telegramId: order.telegram_id,
      starsAmount: Number(order.stars_amount),
      payload: order.payload,
    });
    if (!normalized.ok) return normalized;

    const payment = normalized.payment;
    const priorCharge = storage.sql.exec(
      "SELECT transaction_id FROM meteor_test_transactions WHERE provider_charge_id=?",
      payment.telegramPaymentChargeId
    ).toArray()[0];
    if (priorCharge) return { ok: true, duplicate: true, credited: 0 };

    if (order.status !== "pending") return { ok: false, reason: "order_already_settled" };

    const wallet = storage.sql.exec(
      "SELECT balance FROM meteor_test_wallets WHERE telegram_id=?",
      order.telegram_id
    ).toArray()[0];
    const balance = (Number(wallet?.balance) || 0) + Number(order.meteors);
    if (!Number.isSafeInteger(balance) || balance < 0) {
      throw new RangeError("Test wallet balance overflow");
    }
    const transactionId = crypto.randomUUID();
    storage.sql.exec(
      "INSERT INTO meteor_test_wallets (telegram_id,balance,updated_at) VALUES (?,?,?) " +
      "ON CONFLICT(telegram_id) DO UPDATE SET balance=excluded.balance,updated_at=excluded.updated_at",
      order.telegram_id, balance, now
    );
    storage.sql.exec(
      "INSERT INTO meteor_test_transactions (transaction_id,order_id,telegram_id,provider,provider_charge_id,stars_amount,meteors,balance_after,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
      transactionId, orderId, order.telegram_id, "telegram_stars_test",
      payment.telegramPaymentChargeId, payment.starsAmount, Number(order.meteors),
      balance, now, JSON.stringify({ currency: "XTR", payload: payment.payload })
    );
    storage.sql.exec(
      "UPDATE meteor_test_orders SET status='settled',settled_at=? WHERE order_id=? AND status='pending'",
      now, orderId
    );
    return { ok: true, duplicate: false, credited: Number(order.meteors), balance, transactionId };
  });
}

export function getMeteorStarsTestWallet(storage, telegramId) {
  requireTestStorage(storage);
  const id = String(telegramId ?? "");
  if (!/^[0-9]{1,24}$/.test(id)) throw new TypeError("Invalid Telegram user id");
  const row = storage.sql.exec(
    "SELECT balance,updated_at FROM meteor_test_wallets WHERE telegram_id=?", id
  ).toArray()[0];
  return { telegramId: id, balance: Number(row?.balance) || 0, updatedAt: Number(row?.updated_at) || 0 };
}

export function listMeteorStarsTestTransactions(storage, telegramId, limit = 50) {
  requireTestStorage(storage);
  const id = String(telegramId ?? "");
  if (!/^[0-9]{1,24}$/.test(id) || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("Invalid test transaction query");
  }
  return storage.sql.exec(
    "SELECT transaction_id,order_id,provider_charge_id,stars_amount,meteors,balance_after,created_at " +
    "FROM meteor_test_transactions WHERE telegram_id=? ORDER BY created_at DESC LIMIT ?",
    id, limit
  ).toArray();
}
