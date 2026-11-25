import test from "node:test";
import assert from "node:assert/strict";
import { readMeteorWalletSnapshot } from "../src/meteor-wallet-store.js";
import {
  initializeMeteorStarsTestLedger,
  createMeteorStarsTestOrder,
  settleMeteorStarsTestPayment,
  getMeteorStarsTestWallet,
  listMeteorStarsTestTransactions,
} from "../src/meteor-stars-test-ledger.js";

class MemorySql {
  constructor() {
    this.orders = new Map();
    this.wallets = new Map();
    this.transactions = new Map();
    this.productionWallets = new Map();
    this.productionTransactions = [];
    this.failTransactionInsert = false;
    this.failWalletWrite = false;
    this.failOrderUpdate = false;
  }
  exec(query, ...p) {
    const q = query.replace(/\s+/g, " ").trim();
    if (q.startsWith("CREATE ")) return { toArray: () => [] };
    if (q.startsWith("INSERT OR IGNORE INTO meteor_wallets")) {
      const [telegram_id, updated_at] = p;
      if (!this.productionWallets.has(telegram_id)) this.productionWallets.set(telegram_id, { balance: 0, updated_at });
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT balance,updated_at FROM meteor_wallets")) {
      const row = this.productionWallets.get(p[0]);
      return { toArray: () => row ? [{ ...row }] : [] };
    }
    if (q.startsWith("SELECT id,kind,amount,balance_after,status,provider,created_at FROM meteor_transactions")) {
      return { toArray: () => this.productionTransactions.filter(x => x.telegram_id === p[0]).slice(0,50).map(({telegram_id,...row}) => ({...row})) };
    }
    if (q.startsWith("INSERT INTO meteor_test_orders")) {
      const [order_id, telegram_id, pack_id, stars_amount, meteors, payload, status, created_at] = p;
      this.orders.set(order_id, { order_id, telegram_id, pack_id, stars_amount, meteors, payload, status, created_at });
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT order_id,telegram_id,pack_id")) {
      const row = this.orders.get(p[0]);
      return { toArray: () => row ? [{ ...row }] : [] };
    }
    if (q.startsWith("SELECT transaction_id FROM meteor_test_transactions WHERE provider_charge_id")) {
      const row = [...this.transactions.values()].find(x => x.provider_charge_id === p[0]);
      return { toArray: () => row ? [{ transaction_id: row.transaction_id }] : [] };
    }
    if (q.startsWith("SELECT balance FROM meteor_test_wallets")) {
      const row = this.wallets.get(p[0]);
      return { toArray: () => row ? [{ balance: row.balance }] : [] };
    }
    if (q.startsWith("INSERT INTO meteor_test_wallets")) {
      if (this.failWalletWrite) throw new Error("simulated wallet write failure");
      const [telegram_id, balance, updated_at] = p;
      this.wallets.set(telegram_id, { balance, updated_at });
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT INTO meteor_test_transactions")) {
      if (this.failTransactionInsert) throw new Error("simulated ledger insert failure");
      const [transaction_id, order_id, telegram_id, provider, provider_charge_id, stars_amount, meteors, balance_after, created_at, details_json] = p;
      if ([...this.transactions.values()].some(x => x.provider_charge_id === provider_charge_id)) {
        throw new Error("unique provider charge constraint");
      }
      this.transactions.set(transaction_id, { transaction_id, order_id, telegram_id, provider, provider_charge_id, stars_amount, meteors, balance_after, created_at, details_json });
      return { toArray: () => [] };
    }
    if (q.startsWith("UPDATE meteor_test_orders SET status='settled'")) {
      if (this.failOrderUpdate) throw new Error("simulated order update failure");
      const [settled_at, order_id] = p;
      const row = this.orders.get(order_id);
      if (row?.status === "pending") Object.assign(row, { status: "settled", settled_at });
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT balance,updated_at FROM meteor_test_wallets")) {
      const row = this.wallets.get(p[0]);
      return { toArray: () => row ? [{ ...row }] : [] };
    }
    if (q.startsWith("SELECT transaction_id,order_id,provider_charge_id")) {
      return { toArray: () => [...this.transactions.values()]
        .filter(x => x.telegram_id === p[0])
        .sort((a,b) => b.created_at-a.created_at)
        .slice(0,p[1])
        .map(x => ({ ...x })) };
    }
    throw new Error("Unhandled SQL in test fake: " + q);
  }
}
class MemoryStorage {
  constructor() { this.sql = new MemorySql(); }
  transactionSync(callback) {
    const snapshot = {
      orders: structuredClone(this.sql.orders),
      wallets: structuredClone(this.sql.wallets),
      transactions: structuredClone(this.sql.transactions),
    };
    try { return callback(); }
    catch (error) {
      this.sql.orders = snapshot.orders;
      this.sql.wallets = snapshot.wallets;
      this.sql.transactions = snapshot.transactions;
      throw error;
    }
  }
}
function payment(order, overrides = {}) {
  return {
    date: 1795710000,
    from: { id: Number(order.telegramId) },
    successful_payment: {
      currency: "XTR",
      total_amount: order.starsAmount,
      invoice_payload: order.payload,
      telegram_payment_charge_id: "persistent-charge-1",
      ...overrides,
    },
  };
}
function fixture(storage) {
  initializeMeteorStarsTestLedger(storage);
  return createMeteorStarsTestOrder(storage, {
    telegramId: "123456789", packId: "meteor_50", starsAmount: 75, meteors: 50,
  }, 1795710000000);
}


test("test ledger orders, balances and history survive storage wrapper recreation", () => {
  const originalStorage = new MemoryStorage();
  const order = fixture(originalStorage);
  const settled = settleMeteorStarsTestPayment(
    originalStorage, order.orderId, payment(order), 1795710001000
  );
  assert.equal(settled.ok, true);

  // A new wrapper models a recreated Durable Object storage handle over the
  // same persistent SQLite backing store; it is not a live Cloudflare runtime test.
  const restartedStorage = new MemoryStorage();
  restartedStorage.sql = originalStorage.sql;
  initializeMeteorStarsTestLedger(restartedStorage);

  assert.equal(getMeteorStarsTestWallet(restartedStorage, order.telegramId).balance, 50);
  assert.equal(listMeteorStarsTestTransactions(restartedStorage, order.telegramId).length, 1);
  assert.equal(restartedStorage.sql.orders.get(order.orderId).status, "settled");
});

test("test wallets and transaction histories are isolated per Telegram player", () => {
  const storage = new MemoryStorage();
  const firstOrder = fixture(storage);
  const secondOrder = createMeteorStarsTestOrder(storage, {
    telegramId: "987654321", packId: "meteor_100", starsAmount: 150, meteors: 100,
  }, 1795710000001);

  const first = settleMeteorStarsTestPayment(
    storage, firstOrder.orderId, payment(firstOrder, {
      telegram_payment_charge_id: "player-one-charge",
    }), 1795710001000
  );
  const second = settleMeteorStarsTestPayment(
    storage, secondOrder.orderId, payment(secondOrder, {
      telegram_payment_charge_id: "player-two-charge",
    }), 1795710002000
  );

  assert.equal(first.balance, 50);
  assert.equal(second.balance, 100);
  assert.equal(getMeteorStarsTestWallet(storage, firstOrder.telegramId).balance, 50);
  assert.equal(getMeteorStarsTestWallet(storage, secondOrder.telegramId).balance, 100);
  assert.deepEqual(
    listMeteorStarsTestTransactions(storage, firstOrder.telegramId).map(row => row.meteors),
    [50]
  );
  assert.deepEqual(
    listMeteorStarsTestTransactions(storage, secondOrder.telegramId).map(row => row.meteors),
    [100]
  );
});

test("creates persistent test orders with TEST_ONLY payloads", () => {
  const storage = new MemoryStorage();
  const order = fixture(storage);
  assert.match(order.payload, /^TEST_ONLY:meteor:/);
  assert.equal(storage.sql.orders.get(order.orderId).status, "pending");
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 0);
});

test("settles payment atomically into dedicated test wallet and transaction ledger", () => {
  const storage = new MemoryStorage();
  const order = fixture(storage);
  const result = settleMeteorStarsTestPayment(storage, order.orderId, payment(order), 1795710001000);
  assert.equal(result.ok, true);
  assert.equal(result.credited, 50);
  assert.equal(result.balance, 50);
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 50);
  const rows = listMeteorStarsTestTransactions(storage, order.telegramId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, "telegram_stars_test");
  assert.equal(rows[0].provider_charge_id, "persistent-charge-1");
  assert.equal(storage.sql.orders.get(order.orderId).status, "settled");
});

test("replayed charge is idempotent and a second charge cannot settle the order", () => {
  const storage = new MemoryStorage();
  const order = fixture(storage);
  const first = settleMeteorStarsTestPayment(storage, order.orderId, payment(order), 1795710001000);
  const replay = settleMeteorStarsTestPayment(storage, order.orderId, payment(order), 1795710002000);
  const secondCharge = settleMeteorStarsTestPayment(storage, order.orderId,
    payment(order, { telegram_payment_charge_id: "persistent-charge-2" }), 1795710003000);
  assert.equal(first.credited, 50);
  assert.deepEqual(replay, { ok: true, duplicate: true, credited: 0 });
  assert.deepEqual(secondCharge, { ok: false, reason: "order_already_settled" });
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 50);
  assert.equal(listMeteorStarsTestTransactions(storage, order.telegramId).length, 1);
});

test("rejects wrong user, amount, currency and payload without writing", () => {
  const storage = new MemoryStorage();
  const order = fixture(storage);
  for (const bad of [
    payment(order, { total_amount: 1 }),
    payment(order, { currency: "RUB" }),
    payment(order, { invoice_payload: "forged" }),
  ]) {
    assert.equal(settleMeteorStarsTestPayment(storage, order.orderId, bad).ok, false);
  }
  const wrongUser = payment(order);
  wrongUser.from.id = 987654321;
  assert.equal(settleMeteorStarsTestPayment(storage, order.orderId, wrongUser).ok, false);
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 0);
  assert.equal(listMeteorStarsTestTransactions(storage, order.telegramId).length, 0);
});

test("rolls back wallet and order when transaction insert fails", () => {
  const storage = new MemoryStorage();
  const order = fixture(storage);
  storage.sql.failTransactionInsert = true;
  assert.throws(() => settleMeteorStarsTestPayment(storage, order.orderId, payment(order)));
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 0);
  assert.equal(storage.sql.orders.get(order.orderId).status, "pending");
  assert.equal(listMeteorStarsTestTransactions(storage, order.telegramId).length, 0);
});

test("rejects invalid fixtures and query parameters", () => {
  const storage = new MemoryStorage();
  initializeMeteorStarsTestLedger(storage);
  assert.throws(() => createMeteorStarsTestOrder(storage, {
    telegramId: "abc", packId: "meteor_10", starsAmount: 1, meteors: 10,
  }), TypeError);
  assert.throws(() => getMeteorStarsTestWallet(storage, "bad-id"), TypeError);
  assert.throws(() => listMeteorStarsTestTransactions(storage, "123456789", 500), TypeError);
  assert.deepEqual(settleMeteorStarsTestPayment(storage, "missing", {}), {
    ok: false, reason: "order_not_found",
  });
});


test("test Stars settlement cannot change the production Meteor wallet", () => {
  const storage = new MemoryStorage();
  storage.sql.productionWallets.set("123456789", { balance: 777, updated_at: 1795710000000 });
  const order = fixture(storage);

  const settled = settleMeteorStarsTestPayment(
    storage, order.orderId, payment(order), 1795710001000
  );
  assert.equal(settled.ok, true);
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 50);

  const production = readMeteorWalletSnapshot(
    storage, order.telegramId, 1795710002000
  );
  assert.equal(production.balance, 777);
  assert.deepEqual(production.transactions, []);
});


test("a Telegram charge ID cannot credit a second account or a second order", () => {
  const storage = new MemoryStorage();
  const firstOrder = fixture(storage);
  const secondOrder = createMeteorStarsTestOrder(storage, {
    telegramId: "987654321", packId: "meteor_50", starsAmount: 75, meteors: 50,
  }, 1795710000001);

  const first = settleMeteorStarsTestPayment(
    storage, firstOrder.orderId, payment(firstOrder), 1795710001000
  );
  const reusedCharge = settleMeteorStarsTestPayment(
    storage, secondOrder.orderId, payment(secondOrder), 1795710002000
  );

  assert.equal(first.credited, 50);
  assert.deepEqual(reusedCharge, { ok: true, duplicate: true, credited: 0 });
  assert.equal(getMeteorStarsTestWallet(storage, firstOrder.telegramId).balance, 50);
  assert.equal(getMeteorStarsTestWallet(storage, secondOrder.telegramId).balance, 0);
  assert.equal(listMeteorStarsTestTransactions(storage, firstOrder.telegramId).length, 1);
  assert.equal(listMeteorStarsTestTransactions(storage, secondOrder.telegramId).length, 0);
});

test("a rejected forged payment does not reserve its charge ID", () => {
  const storage = new MemoryStorage();
  const order = fixture(storage);
  const forged = payment(order, { invoice_payload: "TEST_ONLY:meteor:forged" });

  const rejected = settleMeteorStarsTestPayment(storage, order.orderId, forged);
  assert.deepEqual(rejected, { ok: false, reason: "payload_mismatch" });
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 0);
  assert.equal(listMeteorStarsTestTransactions(storage, order.telegramId).length, 0);

  const legitimate = settleMeteorStarsTestPayment(
    storage, order.orderId, payment(order), 1795710002000
  );
  assert.equal(legitimate.ok, true);
  assert.equal(legitimate.credited, 50);
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 50);
  assert.equal(listMeteorStarsTestTransactions(storage, order.telegramId).length, 1);
});

test("a valid payment update cannot be applied to a different order", () => {
  const storage = new MemoryStorage();
  const firstOrder = fixture(storage);
  const secondOrder = createMeteorStarsTestOrder(storage, {
    telegramId: firstOrder.telegramId, packId: "meteor_100", starsAmount: 150, meteors: 100,
  }, 1795710000001);

  const crossOrder = settleMeteorStarsTestPayment(
    storage, secondOrder.orderId, payment(firstOrder), 1795710001000
  );
  assert.deepEqual(crossOrder, { ok: false, reason: "amount_mismatch" });
  assert.equal(getMeteorStarsTestWallet(storage, firstOrder.telegramId).balance, 0);
  assert.equal(listMeteorStarsTestTransactions(storage, firstOrder.telegramId).length, 0);

  const correctOrderPayment = payment(secondOrder, {
    telegram_payment_charge_id: "persistent-charge-2",
  });
  const settled = settleMeteorStarsTestPayment(
    storage, secondOrder.orderId, correctOrderPayment, 1795710002000
  );
  assert.equal(settled.ok, true);
  assert.equal(settled.credited, 100);
  assert.equal(getMeteorStarsTestWallet(storage, firstOrder.telegramId).balance, 100);
});


test("rejects invalid settlement timestamps without changing order or wallet", () => {
  const storage = new MemoryStorage();
  const order = fixture(storage);
  for (const invalidTime of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    assert.deepEqual(
      settleMeteorStarsTestPayment(storage, order.orderId, payment(order), invalidTime),
      { ok: false, reason: "invalid_settlement_timestamp" }
    );
  }
  assert.equal(storage.sql.orders.get(order.orderId).status, "pending");
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 0);
  assert.equal(listMeteorStarsTestTransactions(storage, order.telegramId).length, 0);
});

test("rolls back all test-ledger writes if the wallet write fails", () => {
  const storage = new MemoryStorage();
  const order = fixture(storage);
  storage.sql.failWalletWrite = true;
  assert.throws(
    () => settleMeteorStarsTestPayment(storage, order.orderId, payment(order), 1795710001000),
    /simulated wallet write failure/
  );
  assert.equal(storage.sql.orders.get(order.orderId).status, "pending");
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 0);
  assert.equal(listMeteorStarsTestTransactions(storage, order.telegramId).length, 0);
});

test("rolls back wallet and transaction if the order status update fails", () => {
  const storage = new MemoryStorage();
  const order = fixture(storage);
  storage.sql.failOrderUpdate = true;
  assert.throws(
    () => settleMeteorStarsTestPayment(storage, order.orderId, payment(order), 1795710001000),
    /simulated order update failure/
  );
  assert.equal(storage.sql.orders.get(order.orderId).status, "pending");
  assert.equal(getMeteorStarsTestWallet(storage, order.telegramId).balance, 0);
  assert.equal(listMeteorStarsTestTransactions(storage, order.telegramId).length, 0);
});


test("wallet balance reconciles with the cumulative test transaction ledger", () => {
  const storage = new MemoryStorage();
  const first = fixture(storage);
  const second = createMeteorStarsTestOrder(storage, {
    telegramId: first.telegramId, packId: "meteor_100", starsAmount: 150, meteors: 100,
  }, 1795710000001);
  const third = createMeteorStarsTestOrder(storage, {
    telegramId: first.telegramId, packId: "meteor_10", starsAmount: 15, meteors: 10,
  }, 1795710000002);

  for (const [order, charge, time] of [
    [first, "reconcile-charge-1", 1795710001000],
    [second, "reconcile-charge-2", 1795710002000],
    [third, "reconcile-charge-3", 1795710003000],
  ]) {
    const result = settleMeteorStarsTestPayment(
      storage, order.orderId, payment(order, { telegram_payment_charge_id: charge }), time
    );
    assert.equal(result.ok, true);
  }

  const rows = listMeteorStarsTestTransactions(storage, first.telegramId).reverse();
  const creditedTotal = rows.reduce((sum, row) => sum + Number(row.meteors), 0);
  assert.equal(creditedTotal, 160);
  assert.equal(getMeteorStarsTestWallet(storage, first.telegramId).balance, creditedTotal);

  let runningBalance = 0;
  for (const row of rows) {
    runningBalance += Number(row.meteors);
    assert.equal(Number(row.balance_after), runningBalance);
  }
});
