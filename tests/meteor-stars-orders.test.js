import test from "node:test";
import assert from "node:assert/strict";
import {
  createMeteorOrder,
  findMeteorOrderByPayload,
  settleMeteorPayment,
  refundMeteorPayment,
  listMeteorOrders,
} from "../src/meteor-stars-orders.js";
import { findMeteorPack } from "../src/meteor-stars-packs.js";
import { buildMeteorInvoicePayload, callTelegramApi } from "../src/telegram-bot-api.js";

/**
 * Mirrors the production SQL surface used by meteor-stars-orders.js, including
 * the unique (provider, provider_charge_id) constraint and transactional
 * rollback, so the settlement rules are exercised without workerd.
 */
class MemorySql {
  constructor() {
    this.orders = new Map();
    this.wallets = new Map();
    this.transactions = new Map();
    this.referralAttributions = new Map();
    this.referralRewards = new Map();
    this.referralDebts = new Map();
    this.referralPending = new Map();
    this.failLedger = false;
  }
  exec(query, ...p) {
    const q = query.replace(/\s+/g, " ").trim();
    if (q.startsWith("CREATE ")) return { toArray: () => [] };
    if (q.startsWith("INSERT INTO meteor_orders")) {
      const [order_id, telegram_id, pack_id, stars_amount, meteors, payload, created_at] = p;
      this.orders.set(order_id, { order_id, telegram_id, pack_id, stars_amount, meteors, payload, status: "pending", created_at, settled_at: 0, telegram_payment_charge_id: null, details_json: "{}" });
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT order_id,telegram_id,pack_id") && q.includes("WHERE payload=?")) {
      const row = [...this.orders.values()].find((x) => x.payload === p[0]);
      return { toArray: () => row ? [{ ...row }] : [] };
    }
    if (q.startsWith("SELECT order_id,telegram_id,pack_id") && q.includes("WHERE order_id=? AND telegram_id=?")) {
      const row = this.orders.get(p[0]);
      return { toArray: () => row && row.telegram_id === p[1] ? [{ ...row }] : [] };
    }
    if (q.startsWith("SELECT order_id,telegram_id,pack_id") && q.includes("WHERE telegram_id=? ORDER BY")) {
      return { toArray: () => [...this.orders.values()].filter((x) => x.telegram_id === p[0]).sort((a, b) => b.created_at - a.created_at).slice(0, p[1]).map((x) => ({ ...x })) };
    }
    if (q.startsWith("SELECT referrer_id FROM referral_attributions WHERE referred_id=?")) {
      const row = this.referralAttributions.get(p[0]);
      return { toArray: () => row ? [{ referrer_id: row.referrer_id }] : [] };
    }
    if (q.startsWith("SELECT id FROM referral_rewards WHERE reward_type=? AND source_id=?")) {
      const row = this.referralRewards.get(p[0] + ":" + p[1]);
      return { toArray: () => row ? [{ id: row.id }] : [] };
    }
    if (q.startsWith("SELECT p.id,p.amount FROM referral_pending_rewards")) {
      const reward = this.referralRewards.get(p[0] + ":" + p[1]);
      const row = reward && [...this.referralPending.values()].find(x => x.reward_id === reward.id && x.claimed_at === 0 && x.cancelled_at === 0);
      return { toArray: () => row ? [{ id: row.id, amount: row.amount }] : [] };
    }
    if (q.startsWith("SELECT referrer_id,referred_id,amount,details_json FROM referral_rewards")) {
      const row = this.referralRewards.get(p[0] + ":" + p[1]);
      return { toArray: () => row ? [{ referrer_id: row.referrer_id, referred_id: row.referred_id, amount: row.amount, details_json: row.details_json }] : [] };
    }
    if (q.startsWith("SELECT balance FROM referral_meteor_debts WHERE telegram_id=?")) {
      const row = this.referralDebts.get(p[0]);
      return { toArray: () => row ? [{ balance: row.balance }] : [] };
    }
    if (q.startsWith("INSERT INTO referral_meteor_debts")) {
      this.referralDebts.set(p[0], { balance: p[1], updated_at: p[2] });
      return { toArray: () => [] };
    }
    if (q.startsWith("DELETE FROM referral_meteor_debts")) {
      this.referralDebts.delete(p[0]);
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT INTO referral_pending_rewards")) {
      const [id, telegram_id, reward_id, currency, amount, created_at] = p;
      this.referralPending.set(id, { id, telegram_id, reward_id, currency, amount, created_at, claimed_at: 0, cancelled_at: 0 });
      return { toArray: () => [] };
    }
    if (q.startsWith("UPDATE referral_pending_rewards SET cancelled_at")) {
      const row = this.referralPending.get(p[1]);
      if (row && row.claimed_at === 0 && row.cancelled_at === 0) row.cancelled_at = p[0];
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT INTO referral_rewards")) {
      const [id, referrer_id, referred_id, reward_type, source_id, currency, amount, created_at, details_json] = p;
      const key = reward_type + ":" + source_id;
      if (this.referralRewards.has(key)) throw new Error("duplicate referral reward");
      this.referralRewards.set(key, { id, referrer_id, referred_id, reward_type, source_id, currency, amount, created_at, details_json });
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT amount,details_json FROM meteor_transactions WHERE telegram_id=? AND kind='referral_debt_recovery'")) {
      const row = [...this.transactions.values()].find((x) =>
        x.telegram_id === p[0] && x.kind === "referral_debt_recovery" &&
        x.provider === p[1] && x.provider_charge_id === p[2]
      );
      return { toArray: () => row ? [{ amount: row.amount, details_json: row.details_json }] : [] };
    }
    if (q.startsWith("SELECT id,telegram_id,details_json FROM meteor_transactions")) {
      const row = [...this.transactions.values()].find((x) => x.provider === p[0] && x.provider_charge_id === p[1]);
      return { toArray: () => row ? [{ id: row.id, telegram_id: row.telegram_id, details_json: row.details_json }] : [] };
    }
    if (q.startsWith("SELECT id FROM meteor_transactions WHERE telegram_id=? AND provider=?")) {
      const row = [...this.transactions.values()].find((x) =>
        x.telegram_id === p[0] && x.provider === p[1] && x.provider_charge_id === p[2]
      );
      return { toArray: () => row ? [{ id: row.id }] : [] };
    }
    if (q.startsWith("SELECT id FROM meteor_transactions")) {
      const row = [...this.transactions.values()].find((x) => x.provider === p[0] && x.provider_charge_id === p[1]);
      return { toArray: () => row ? [{ id: row.id }] : [] };
    }
    if (q.startsWith("SELECT balance FROM meteor_wallets")) {
      const row = this.wallets.get(p[0]);
      return { toArray: () => row ? [{ balance: row.balance }] : [] };
    }
    if (q.startsWith("INSERT INTO meteor_wallets")) {
      const [telegram_id, balance, updated_at] = p;
      this.wallets.set(telegram_id, { balance, updated_at });
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT INTO meteor_transactions")) {
      if (this.failLedger) throw new Error("simulated ledger failure");
      const [id, telegram_id, kind, amount, balance_after, status, provider, provider_charge_id, created_at, details_json] = p;
      if ([...this.transactions.values()].some((x) => x.provider === provider && x.provider_charge_id === provider_charge_id)) {
        throw new Error("unique provider charge constraint");
      }
      this.transactions.set(id, { id, telegram_id, kind, amount, balance_after, status, provider, provider_charge_id, created_at, details_json });
      return { toArray: () => [] };
    }
    if (q.startsWith("UPDATE meteor_orders SET status='settled'")) {
      const [settled_at, charge, order_id] = p;
      const row = this.orders.get(order_id);
      if (row?.status === "pending") Object.assign(row, { status: "settled", settled_at, telegram_payment_charge_id: charge });
      return { toArray: () => [] };
    }
    if (q.startsWith("UPDATE meteor_orders SET status='refunded'")) {
      const [details_json, order_id] = p;
      const row = this.orders.get(order_id);
      if (row?.status === "settled") Object.assign(row, { status: "refunded", details_json });
      return { toArray: () => [] };
    }
    throw new Error("Unhandled SQL in test fake: " + q);
  }
}

class MemoryStorage {
  constructor() { this.sql = new MemorySql(); this.commits = 0; }
  transactionSync(callback) {
    const snapshot = {
      orders: structuredClone(this.sql.orders),
      wallets: structuredClone(this.sql.wallets),
      transactions: structuredClone(this.sql.transactions),
      referralAttributions: structuredClone(this.sql.referralAttributions),
      referralRewards: structuredClone(this.sql.referralRewards),
      referralDebts: structuredClone(this.sql.referralDebts),
      referralPending: structuredClone(this.sql.referralPending),
    };
    try {
      const result = callback();
      this.commits += 1;
      return result;
    } catch (error) {
      this.sql.orders = snapshot.orders;
      this.sql.wallets = snapshot.wallets;
      this.sql.transactions = snapshot.transactions;
      this.sql.referralAttributions = snapshot.referralAttributions;
      this.sql.referralRewards = snapshot.referralRewards;
      this.sql.referralDebts = snapshot.referralDebts;
      this.sql.referralPending = snapshot.referralPending;
      throw error;
    }
  }
}

const USER = "123456789";
const OTHER_USER = "987654321";

function newOrder(storage, packId = "meteor_50", telegramId = USER) {
  return createMeteorOrder(storage, { telegramId, pack: findMeteorPack(packId), now: 1795710000000 });
}

function payment(order, overrides = {}) {
  return {
    date: 1795710000,
    from: { id: Number(order.telegramId) },
    successful_payment: {
      currency: "XTR",
      total_amount: order.starsAmount,
      invoice_payload: order.payload,
      telegram_payment_charge_id: "prod-charge-1",
      ...overrides,
    },
  };
}

test("creates a pending order with a prefixed, unique payload", () => {
  const storage = new MemoryStorage();
  const order = newOrder(storage);
  assert.equal(order.status, "pending");
  assert.equal(order.meteors, 50);
  assert.equal(order.starsAmount, 75);
  assert.match(order.payload, /^meteor:v1:[0-9a-f-]{36}$/);
  assert.deepEqual(findMeteorOrderByPayload(storage, order.payload), order);
  assert.equal(findMeteorOrderByPayload(storage, "TEST_ONLY:meteor:x"), null);
  assert.equal(findMeteorOrderByPayload(storage, "meteor:v1:not-a-uuid"), null);
  assert.equal(listMeteorOrders(storage, USER).length, 1);
});

test("rejects invalid orders and unknown packs", () => {
  const storage = new MemoryStorage();
  assert.throws(() => createMeteorOrder(storage, { telegramId: "abc", pack: findMeteorPack("meteor_10") }), TypeError);
  assert.throws(() => createMeteorOrder(storage, { telegramId: USER, pack: null }), TypeError);
  assert.throws(() => createMeteorOrder(storage, { telegramId: USER, pack: { id: "x", stars: 0, meteors: 10 } }), TypeError);
  assert.equal(findMeteorPack("meteor_999"), null);
});

test("settles a verified payment exactly once and credits the production wallet", () => {
  const storage = new MemoryStorage();
  const order = newOrder(storage);
  const result = settleMeteorPayment(storage, { payload: order.payload, message: payment(order) });
  assert.equal(result.ok, true);
  assert.equal(result.duplicate, false);
  assert.equal(result.credited, 50);
  assert.equal(result.balance, 50);
  assert.equal(storage.sql.wallets.get(USER).balance, 50);
  assert.equal(findMeteorOrderByPayload(storage, order.payload).status, "settled");

  const replay = settleMeteorPayment(storage, { payload: order.payload, message: payment(order) });
  assert.deepEqual(replay, { ok: true, duplicate: true, credited: 0 });
  assert.equal(storage.sql.wallets.get(USER).balance, 50);
  assert.equal([...storage.sql.transactions.values()].filter((x) => x.kind === "purchase").length, 1);
});

test("rejects forged amount, currency, user, payload and missing charge id", () => {
  const storage = new MemoryStorage();
  const order = newOrder(storage);
  const cases = [
    payment(order, { total_amount: 1 }),
    payment(order, { currency: "RUB" }),
    payment(order, { invoice_payload: "meteor:v1:00000000-0000-0000-0000-000000000000" }),
    payment(order, { telegram_payment_charge_id: "" }),
  ];
  for (const message of cases) {
    const result = settleMeteorPayment(storage, { payload: order.payload, message });
    assert.equal(result.ok, false);
    assert.equal(storage.sql.wallets.has(USER), false);
    assert.equal(storage.sql.transactions.size, 0);
  }
  const otherUserMessage = payment(order);
  otherUserMessage.from.id = Number(OTHER_USER);
  assert.equal(settleMeteorPayment(storage, { payload: order.payload, message: otherUserMessage }).reason, "user_mismatch");
  assert.equal(settleMeteorPayment(storage, { payload: "meteor:v1:00000000-0000-0000-0000-000000000000", message: payment(order) }).reason, "order_not_found");
});

test("a charge id cannot be replayed against a second order", () => {
  const storage = new MemoryStorage();
  const first = newOrder(storage);
  const second = newOrder(storage, "meteor_100", OTHER_USER);
  assert.equal(settleMeteorPayment(storage, { payload: first.payload, message: payment(first) }).ok, true);

  const replayForOther = payment(second, { telegram_payment_charge_id: "prod-charge-1" });
  const replay = settleMeteorPayment(storage, { payload: second.payload, message: replayForOther });
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, "charge_reused");
  assert.equal(storage.sql.wallets.get(OTHER_USER), undefined);
  assert.equal(storage.sql.wallets.get(USER).balance, 50);
  assert.equal(findMeteorOrderByPayload(storage, second.payload).status, "pending");

  // The second order can still be settled by its own genuine charge.
  const genuine = settleMeteorPayment(storage, { payload: second.payload, message: payment(second, { telegram_payment_charge_id: "prod-charge-3" }) });
  assert.equal(genuine.ok, true);
  assert.equal(genuine.credited, 100);
  assert.equal(storage.sql.wallets.get(OTHER_USER).balance, 100);
});

test("rolls the settlement back when the ledger insert fails", () => {
  const storage = new MemoryStorage();
  const order = newOrder(storage);
  storage.sql.failLedger = true;
  assert.throws(() => settleMeteorPayment(storage, { payload: order.payload, message: payment(order) }), /simulated ledger failure/);
  assert.equal(storage.sql.wallets.has(USER), false);
  assert.equal(findMeteorOrderByPayload(storage, order.payload).status, "pending");
});

test("refunds debited Meteors and clamps at zero when they were already spent", () => {
  const storage = new MemoryStorage();
  const order = newOrder(storage);
  settleMeteorPayment(storage, { payload: order.payload, message: payment(order) });
  const refundMessage = {
    date: 1795710100,
    from: { id: Number(USER) },
    refunded_payment: {
      currency: "XTR",
      total_amount: order.starsAmount,
      invoice_payload: order.payload,
      telegram_payment_charge_id: "prod-charge-1",
    },
  };
  const refund = refundMeteorPayment(storage, { payload: order.payload, message: refundMessage });
  assert.equal(refund.ok, true);
  assert.equal(refund.debited, 50);
  assert.equal(storage.sql.wallets.get(USER).balance, 0);
  assert.equal(findMeteorOrderByPayload(storage, order.payload).status, "refunded");
  assert.deepEqual(refundMeteorPayment(storage, { payload: order.payload, message: refundMessage }), { ok: true, duplicate: true, debited: 0 });
  const forgedRefund = {
    ...refundMessage,
    refunded_payment: { ...refundMessage.refunded_payment, telegram_payment_charge_id: "different-charge" },
  };
  assert.deepEqual(refundMeteorPayment(storage, { payload: order.payload, message: forgedRefund }), {
    ok: false, reason: "charge_mismatch",
  });

  const second = newOrder(storage, "meteor_10");
  settleMeteorPayment(storage, { payload: second.payload, message: payment(second, { telegram_payment_charge_id: "prod-charge-2" }) });
  // Simulate the player spending the Meteors before the refund arrives.
  storage.sql.wallets.set(USER, { balance: 4, updated_at: 1795710200000 });
  const partial = refundMeteorPayment(storage, {
    payload: second.payload,
    message: { from: { id: Number(USER) }, refunded_payment: { currency: "XTR", total_amount: second.starsAmount, invoice_payload: second.payload, telegram_payment_charge_id: "prod-charge-2" } },
  });
  assert.equal(partial.debited, 4);
  assert.equal(partial.shortfall, 6);
  assert.equal(storage.sql.wallets.get(USER).balance, 0);
});

test("invoice payload uses XTR, the order payload and the exact Star price", () => {
  const order = { meteors: 100, starsAmount: 150, payload: "meteor:v1:abc" };
  assert.deepEqual(buildMeteorInvoicePayload(order), {
    title: "100 Метеоров",
    description: "Пополнение кошелька Intergalactic Wars",
    payload: "meteor:v1:abc",
    provider_token: "",
    currency: "XTR",
    prices: [{ label: "100 Метеоров", amount: 150 }],
  });
  assert.throws(() => buildMeteorInvoicePayload({ meteors: 0 }), TypeError);
});

test("test pack invoice charges exactly one Star", () => {
  const payload = buildMeteorInvoicePayload({ meteors: 5, starsAmount: 1, payload: "meteor:v1:test" });
  assert.equal(payload.currency, "XTR");
  assert.equal(payload.provider_token, "");
  assert.deepEqual(payload.prices, [{ label: "5 Метеоров", amount: 1 }]);
});

test("Bot API transport reports failures without leaking the token", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: false, status: 401, json: async () => ({ ok: false, description: "Unauthorized" }) };
  };
  await assert.rejects(callTelegramApi("123456:secret-token", "createInvoiceLink", {}, { fetchImpl }), (error) => {
    assert.equal(error.message.includes("secret-token"), false);
    return /Telegram createInvoiceLink failed: Unauthorized/.test(error.message);
  });
  assert.equal(calls[0].url, "https://api.telegram.org/bot123456:secret-token/createInvoiceLink");
});

test("referral receives 10 percent as pending credit and unclaimed refunded rewards are cancelled", () => {
  const storage = new MemoryStorage();
  const order = newOrder(storage, "meteor_50", USER);
  storage.sql.referralAttributions.set(USER, {
    referred_id: USER, referrer_id: OTHER_USER, referral_code: "ValidCode1", created_at: 1795710000000,
  });

  const settled = settleMeteorPayment(storage, { payload: order.payload, message: payment(order) });
  assert.equal(settled.ok, true);
  assert.equal(settled.referralReward.bonus, 5);
  assert.equal(settled.referralReward.pending, true);
  assert.equal(storage.sql.wallets.get(USER).balance, 50);
  assert.equal(storage.sql.wallets.has(OTHER_USER), false);
  const pending = [...storage.sql.referralPending.values()][0];
  assert.equal(pending.amount, 5);
  assert.equal(pending.currency, "meteors");

  const refundMessage = {
    date: 1795710100,
    from: { id: Number(USER) },
    refunded_payment: {
      currency: "XTR",
      total_amount: order.starsAmount,
      invoice_payload: order.payload,
      telegram_payment_charge_id: "prod-charge-1",
    },
  };
  const refunded = refundMeteorPayment(storage, { payload: order.payload, message: refundMessage });
  assert.equal(refunded.ok, true);
  assert.equal(refunded.referralRefund.cancelledPending, true);
  assert.equal(refunded.referralRefund.debited, 0);
  assert.equal(storage.sql.wallets.has(OTHER_USER), false);
  assert.equal(storage.sql.referralDebts.has(OTHER_USER), false);
  assert.ok(storage.sql.referralPending.get(pending.id).cancelled_at > 0);

  const nextOrder = newOrder(storage, "meteor_100", USER);
  const next = settleMeteorPayment(storage, {
    payload: nextOrder.payload,
    message: payment(nextOrder, { telegram_payment_charge_id: "prod-charge-2" }),
  });
  assert.equal(next.referralReward.bonus, 10);
  assert.equal(next.referralReward.pending, true);
  assert.equal(storage.sql.wallets.has(OTHER_USER), false);
  assert.equal(storage.sql.referralDebts.has(OTHER_USER), false);
  assert.equal(storage.sql.referralRewards.get("purchase_meteors:" + order.orderId).amount, 5);
  assert.equal(storage.sql.referralRewards.get("refund_meteors:" + order.orderId).amount, -5);
});

