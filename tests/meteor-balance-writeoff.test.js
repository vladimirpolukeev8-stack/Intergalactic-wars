import test from "node:test";
import assert from "node:assert/strict";
import {
  METEOR_BALANCE_WRITEOFF_KEY,
  writeOffAllMeteorBalances,
  meteorBalanceWriteoffStatus,
  meteorWalletAudit,
} from "../src/meteor-balance-writeoff.js";

/**
 * Minimal SQL surface used by the write-off, with just enough query matching
 * to exercise the real statements without workerd.
 */
class WriteoffStorage {
  constructor(wallets) {
    this.wallets = wallets;
    this.meta = new Map();
    this.transactions = [];
    this.sql = {
      exec: (query, ...params) => this.exec(query.replace(/\s+/g, " ").trim(), params),
    };
  }
  exec(query, params) {
    if (query === "SELECT value FROM app_meta WHERE key=?") {
      const value = this.meta.get(params[0]);
      return { toArray: () => value === undefined ? [] : [{ value }] };
    }
    if (query.startsWith("SELECT telegram_id,balance FROM meteor_wallets WHERE balance>0")) {
      return { toArray: () => [...this.wallets.entries()]
        .filter(([, balance]) => balance > 0)
        .map(([telegram_id, balance]) => ({ telegram_id, balance })) };
    }
    if (query.startsWith("INSERT INTO meteor_transactions")) {
      const [id, telegram_id, kind, amount, balance_after, status, provider, provider_charge_id, created_at, details_json] = params;
      this.transactions.push({ id, telegram_id, kind, amount, balance_after, status, provider, provider_charge_id, created_at, details_json });
      return { toArray: () => [] };
    }
    if (query.startsWith("UPDATE meteor_wallets SET balance=0")) {
      this.wallets.set(params[1], 0);
      return { toArray: () => [] };
    }
    if (query.startsWith("INSERT INTO app_meta")) {
      this.meta.set(params[0], params[1]);
      return { toArray: () => [] };
    }
    if (query.includes("FROM meteor_wallets") && query.includes("COUNT(*)")) {
      const values = [...this.wallets.values()];
      return { toArray: () => [{
        total: values.length,
        funded: values.filter((balance) => balance > 0).length,
        balance: values.reduce((sum, balance) => sum + balance, 0),
      }] };
    }
    if (query.includes("FROM meteor_transactions WHERE kind='writeoff'")) {
      return { toArray: () => [{ entries: this.transactions.filter((tx) => tx.kind === "writeoff").length }] };
    }
    throw new Error("Unexpected query: " + query);
  }
  transactionSync(fn) { return fn(); }
}

test("write-off zeroes every funded wallet and records the previous balance", () => {
  const storage = new WriteoffStorage(new Map([["111", 40], ["222", 7], ["333", 0]]));
  const result = writeOffAllMeteorBalances(storage, { now: 1_795_000_000_000 });

  assert.deepEqual(result, { alreadyDone: false, accounts: 2, writtenOff: 47, completedAt: 1_795_000_000_000 });
  assert.deepEqual([...storage.wallets.entries()], [["111", 0], ["222", 0], ["333", 0]]);
  assert.equal(storage.transactions.length, 2);
  assert.equal(storage.meta.get(METEOR_BALANCE_WRITEOFF_KEY), "1795000000000");

  const first = storage.transactions.find((tx) => tx.telegram_id === "111");
  assert.equal(first.kind, "writeoff");
  assert.equal(first.amount, -40);
  assert.equal(first.balance_after, 0);
  assert.equal(first.provider, "admin_writeoff");
  assert.deepEqual(JSON.parse(first.details_json), { previousBalance: 40, reason: "owner_requested_full_writeoff" });
});

test("write-off is idempotent across Durable Object cold starts", () => {
  const storage = new WriteoffStorage(new Map([["111", 40]]));
  writeOffAllMeteorBalances(storage, { now: 1_795_000_000_000 });
  const second = writeOffAllMeteorBalances(storage, { now: 1_795_000_100_000 });
  assert.equal(second.alreadyDone, true);
  assert.equal(second.accounts, 0);
  assert.equal(second.writtenOff, 0);
  assert.equal(storage.transactions.length, 1);
});

test("audit reports no funded wallets after the write-off", () => {
  const storage = new WriteoffStorage(new Map([["111", 40], ["222", 7]]));
  writeOffAllMeteorBalances(storage, { now: 1_795_000_000_000 });

  assert.deepEqual(meteorWalletAudit(storage), {
    wallets: 2,
    walletsWithBalance: 0,
    balanceTotal: 0,
    writeoffEntries: 2,
  });
  const status = meteorBalanceWriteoffStatus(storage);
  assert.equal(status.completedAt, 1_795_000_000_000);
  assert.equal(status.walletsWithBalance, 0);
});
