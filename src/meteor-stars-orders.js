/**
 * Production Meteor order and settlement helpers.
 *
 * These functions operate on the AccountStore SQLite storage and are the only
 * place where real (non-test) Meteor balances can be credited. They never call
 * Telegram: invoice creation and update delivery live in the Worker.
 */
import { normalizeMeteorStarsSuccessfulPayment } from "./meteor-stars-validation.js";
import { initializeReferralStorage, collectReferralDebtFromIncomingCredit, restoreReferralDebtRecoveryOnPurchaseRefund, rewardReferralMeteorPurchase, refundReferralMeteorPurchase } from "./referral-rewards.js";

export const PRODUCTION_PROVIDER = "telegram_stars";
export const PRODUCTION_REFUND_PROVIDER = "telegram_stars_refund";
const PAYLOAD_PREFIX = "meteor:v1:";
const MAX_PAYLOAD = 128;

export function buildMeteorOrderPayload(orderId) {
  return PAYLOAD_PREFIX + String(orderId);
}

export function isMeteorOrderPayload(value) {
  return typeof value === "string" && value.length > PAYLOAD_PREFIX.length && value.length <= MAX_PAYLOAD &&
    value.startsWith(PAYLOAD_PREFIX) && /^[0-9a-f-]{36}$/i.test(value.slice(PAYLOAD_PREFIX.length));
}

export function initializeMeteorOrders(storage) {
  const sql = storage.sql;
  initializeReferralStorage(storage);
  sql.exec(
    "CREATE TABLE IF NOT EXISTS meteor_orders (" +
    "order_id TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, pack_id TEXT NOT NULL, " +
    "stars_amount INTEGER NOT NULL CHECK(stars_amount > 0), meteors INTEGER NOT NULL CHECK(meteors > 0), " +
    "payload TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','settled','refunded')), " +
    "created_at INTEGER NOT NULL, settled_at INTEGER NOT NULL DEFAULT 0, " +
    "telegram_payment_charge_id TEXT, details_json TEXT NOT NULL DEFAULT '{}')"
  );
  sql.exec("CREATE INDEX IF NOT EXISTS meteor_orders_user_idx ON meteor_orders(telegram_id,created_at DESC)");
  sql.exec("CREATE INDEX IF NOT EXISTS meteor_orders_status_idx ON meteor_orders(status,created_at)");
}

function requireStorage(storage) {
  if (!storage?.sql || typeof storage.transactionSync !== "function") {
    throw new TypeError("SQLite Durable Object storage with transactionSync is required");
  }
}

function toOrder(row) {
  if (!row) return null;
  return {
    orderId: row.order_id,
    telegramId: String(row.telegram_id),
    packId: row.pack_id,
    starsAmount: Number(row.stars_amount),
    meteors: Number(row.meteors),
    payload: row.payload,
    status: row.status,
    createdAt: Number(row.created_at),
    settledAt: Number(row.settled_at) || 0,
    telegramPaymentChargeId: row.telegram_payment_charge_id || "",
  };
}

export function createMeteorOrder(storage, { telegramId, pack, now = Date.now() } = {}) {
  requireStorage(storage);
  const id = String(telegramId ?? "");
  if (!/^[0-9]{1,24}$/.test(id) ||
      !pack || typeof pack !== "object" ||
      !/^[a-z0-9_-]{1,48}$/.test(String(pack.id ?? "")) ||
      !Number.isSafeInteger(pack.stars) || pack.stars <= 0 ||
      !Number.isSafeInteger(pack.meteors) || pack.meteors <= 0 ||
      !Number.isSafeInteger(now) || now <= 0) {
    throw new TypeError("Invalid Meteor order");
  }
  const orderId = crypto.randomUUID();
  const payload = buildMeteorOrderPayload(orderId);
  storage.transactionSync(() => {
    storage.sql.exec(
      "INSERT INTO meteor_orders (order_id,telegram_id,pack_id,stars_amount,meteors,payload,status,created_at) VALUES (?,?,?,?,?,?, 'pending',?)",
      orderId, id, String(pack.id), pack.stars, pack.meteors, payload, now
    );
  });
  return {
    orderId,
    telegramId: id,
    packId: String(pack.id),
    starsAmount: pack.stars,
    meteors: pack.meteors,
    payload,
    status: "pending",
    createdAt: now,
    settledAt: 0,
    telegramPaymentChargeId: "",
  };
}

export function findMeteorOrderByPayload(storage, payload) {
  if (!storage?.sql) throw new TypeError("SQL storage is required");
  if (!isMeteorOrderPayload(payload)) return null;
  const row = storage.sql.exec(
    "SELECT order_id,telegram_id,pack_id,stars_amount,meteors,payload,status,created_at,settled_at,telegram_payment_charge_id FROM meteor_orders WHERE payload=?",
    payload
  ).toArray()[0];
  return toOrder(row);
}

export function getMeteorOrder(storage, orderId, telegramId) {
  if (!storage?.sql) throw new TypeError("SQL storage is required");
  const id = String(orderId ?? "");
  const userId = String(telegramId ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^[0-9]{1,24}$/.test(userId)) return null;
  const row = storage.sql.exec(
    "SELECT order_id,telegram_id,pack_id,stars_amount,meteors,payload,status,created_at,settled_at,telegram_payment_charge_id FROM meteor_orders WHERE order_id=? AND telegram_id=?",
    id, userId
  ).toArray()[0];
  return toOrder(row);
}

export function listMeteorOrders(storage, telegramId, limit = 20) {
  if (!storage?.sql) throw new TypeError("SQL storage is required");
  const id = String(telegramId ?? "");
  if (!/^[0-9]{1,24}$/.test(id) || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new TypeError("Invalid Meteor order query");
  }
  return storage.sql.exec(
    "SELECT order_id,telegram_id,pack_id,stars_amount,meteors,payload,status,created_at,settled_at,telegram_payment_charge_id FROM meteor_orders WHERE telegram_id=? ORDER BY created_at DESC LIMIT ?",
    id, limit
  ).toArray().map(toOrder);
}

/**
 * Settles a verified successful_payment update exactly once.
 *
 * Returns `{ok:true,duplicate:true}` when the charge was already recorded, so
 * Telegram retries are harmless. The wallet, the transaction row and the order
 * status are written inside a single storage transaction.
 */
export function settleMeteorPayment(storage, { payload, message, now = Date.now() } = {}) {
  requireStorage(storage);
  if (!Number.isSafeInteger(now) || now <= 0) return { ok: false, reason: "invalid_settlement_timestamp" };
  return storage.transactionSync(() => {
    const order = findMeteorOrderByPayload(storage, payload);
    if (!order) return { ok: false, reason: "order_not_found" };

    const normalized = normalizeMeteorStarsSuccessfulPayment(message, {
      telegramId: order.telegramId,
      starsAmount: order.starsAmount,
      payload: order.payload,
    });
    if (!normalized.ok) return normalized;
    const payment = normalized.payment;

    const prior = storage.sql.exec(
      "SELECT id,telegram_id,details_json FROM meteor_transactions WHERE provider=? AND provider_charge_id=?",
      PRODUCTION_PROVIDER, payment.telegramPaymentChargeId
    ).toArray()[0];
    if (prior) {
      let priorOrderId = "";
      try { priorOrderId = String(JSON.parse(prior.details_json || "{}").orderId || ""); } catch {}
      if (priorOrderId !== order.orderId || String(prior.telegram_id) !== order.telegramId) {
        // The charge id already belongs to a different order/account. This is a
        // replay attempt: never touch the second order or wallet.
        return { ok: false, reason: "charge_reused" };
      }
      // Mark an order settled if the ledger says the charge was already
      // credited but a previous run crashed before updating the order row.
      storage.sql.exec(
        "UPDATE meteor_orders SET status='settled',settled_at=?,telegram_payment_charge_id=? WHERE order_id=? AND status='pending'",
        now, payment.telegramPaymentChargeId, order.orderId
      );
      return { ok: true, duplicate: true, credited: 0 };
    }

    if (order.status === "refunded") return { ok: false, reason: "order_refunded" };
    if (order.status === "settled") return { ok: false, reason: "order_already_settled" };

    const wallet = storage.sql.exec(
      "SELECT balance FROM meteor_wallets WHERE telegram_id=?", order.telegramId
    ).toArray()[0];
    const balance = (Number(wallet?.balance) || 0) + order.meteors;
    if (!Number.isSafeInteger(balance) || balance < 0) throw new RangeError("Meteor wallet balance overflow");

    const transactionId = crypto.randomUUID();
    storage.sql.exec(
      "INSERT INTO meteor_wallets (telegram_id,balance,updated_at) VALUES (?,?,?) " +
      "ON CONFLICT(telegram_id) DO UPDATE SET balance=excluded.balance,updated_at=excluded.updated_at",
      order.telegramId, balance, now
    );
    storage.sql.exec(
      "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
      transactionId, order.telegramId, "purchase", order.meteors, balance, "completed",
      PRODUCTION_PROVIDER, payment.telegramPaymentChargeId, now,
      JSON.stringify({ orderId: order.orderId, packId: order.packId, stars: payment.starsAmount, currency: "XTR" })
    );
    storage.sql.exec(
      "UPDATE meteor_orders SET status='settled',settled_at=?,telegram_payment_charge_id=? WHERE order_id=? AND status='pending'",
      now, payment.telegramPaymentChargeId, order.orderId
    );
    const debtRecovery = collectReferralDebtFromIncomingCredit(storage, {
      telegramId: order.telegramId,
      amount: order.meteors,
      sourceId: order.orderId,
      sourceType: "purchase",
      now,
    });
    const referralReward = rewardReferralMeteorPurchase(storage, {
      referredId: order.telegramId, orderId: order.orderId, meteors: order.meteors, now,
    });
    const finalBalance = storage.sql.exec(
      "SELECT balance FROM meteor_wallets WHERE telegram_id=?",
      order.telegramId
    ).toArray()[0]?.balance;
    return {
      ok: true,
      duplicate: false,
      credited: order.meteors,
      balance: Number(finalBalance ?? balance),
      transactionId,
      debtRecovery,
      referralReward,
    };
  });
}

/**
 * Handles Telegram's refunded_payment update.
 *
 * If the player already spent the Meteors, only the remaining balance can be
 * taken back; the shortfall is recorded in the order details so support can
 * reconcile it instead of driving the wallet below zero.
 */
export function refundMeteorPayment(storage, { payload, message, now = Date.now() } = {}) {
  requireStorage(storage);
  if (!Number.isSafeInteger(now) || now <= 0) return { ok: false, reason: "invalid_refund_timestamp" };
  return storage.transactionSync(() => {
    const order = findMeteorOrderByPayload(storage, payload);
    if (!order) return { ok: false, reason: "order_not_found" };
    const refund = message?.refunded_payment;
    if (!refund || typeof refund !== "object") return { ok: false, reason: "refund_missing" };
    if (String(message?.from?.id ?? "") !== order.telegramId) return { ok: false, reason: "user_mismatch" };
    if (refund.currency !== "XTR" || refund.total_amount !== order.starsAmount) {
      return { ok: false, reason: "refund_mismatch" };
    }
    const chargeId = String(refund.telegram_payment_charge_id ?? "");
    if (!chargeId || chargeId.length > 256) return { ok: false, reason: "charge_id_missing" };
    if (order.telegramPaymentChargeId !== chargeId) return { ok: false, reason: "charge_mismatch" };
    if (order.status === "refunded") return { ok: true, duplicate: true, debited: 0 };
    if (order.status !== "settled") return { ok: false, reason: "order_not_settled" };

    const prior = storage.sql.exec(
      "SELECT id FROM meteor_transactions WHERE provider=? AND provider_charge_id=?",
      PRODUCTION_REFUND_PROVIDER, chargeId
    ).toArray()[0];
    if (prior) return { ok: true, duplicate: true, debited: 0 };

    // If this purchase previously repaid an inviter's referral chargeback,
    // undo that repayment first. Those Meteors were never spendable in the
    // wallet, so they must not be clawed back a second time from later credits.
    const debtReversal = restoreReferralDebtRecoveryOnPurchaseRefund(storage, {
      telegramId: order.telegramId,
      orderId: order.orderId,
      now,
    });
    const referralDebtRestored = Number(debtReversal?.restored) || 0;
    if (!Number.isSafeInteger(referralDebtRestored) || referralDebtRestored > order.meteors) {
      throw new Error("Referral debt recovery exceeds the refunded purchase amount");
    }
    const refundableMeteors = order.meteors - referralDebtRestored;

    const wallet = storage.sql.exec(
      "SELECT balance FROM meteor_wallets WHERE telegram_id=?", order.telegramId
    ).toArray()[0];
    const current = Number(wallet?.balance) || 0;
    const debited = Math.min(current, refundableMeteors);
    const balance = current - debited;
    const shortfall = refundableMeteors - debited;

    storage.sql.exec(
      "INSERT INTO meteor_wallets (telegram_id,balance,updated_at) VALUES (?,?,?) " +
      "ON CONFLICT(telegram_id) DO UPDATE SET balance=excluded.balance,updated_at=excluded.updated_at",
      order.telegramId, balance, now
    );
    const refundDetails = {
      orderId: order.orderId,
      packId: order.packId,
      stars: order.starsAmount,
      shortfall,
      referralDebtRestored,
    };
    storage.sql.exec(
      "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
      crypto.randomUUID(), order.telegramId, "refund", -debited, balance, "completed",
      PRODUCTION_REFUND_PROVIDER, chargeId, now, JSON.stringify(refundDetails)
    );
    storage.sql.exec(
      "UPDATE meteor_orders SET status='refunded',details_json=? WHERE order_id=? AND status='settled'",
      JSON.stringify({ refundedAt: now, refundedMeteors: debited, shortfall, referralDebtRestored }), order.orderId
    );
    const referralRefund = refundReferralMeteorPurchase(storage, { orderId: order.orderId, now });
    return {
      ok: true,
      duplicate: false,
      debited,
      shortfall,
      balance,
      referralDebtRestored,
      referralRefund,
    };
  });
}
