import test from "node:test";
import assert from "node:assert/strict";
import { readMeteorWalletSnapshot } from "../src/meteor-wallet-store.js";

class PersistentMemorySql {
  constructor() { this.wallets = new Map(); this.transactions = []; }
  exec(query, ...p) {
    const q = query.replace(/\\s+/g, " ").trim();
    if (q.startsWith("INSERT OR IGNORE INTO meteor_wallets")) {
      const [id, now] = p;
      if (!this.wallets.has(id)) this.wallets.set(id, { balance: 0, updated_at: now });
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT balance,updated_at FROM meteor_wallets")) {
      const row = this.wallets.get(p[0]);
      return { toArray: () => row ? [{ ...row }] : [] };
    }
    if (q.startsWith("SELECT id,kind,amount,balance_after,status,provider,created_at FROM meteor_transactions")) {
      return { toArray: () => this.transactions
        .filter(row => row.telegram_id === p[0])
        .sort((a,b) => b.created_at-a.created_at)
        .slice(0,50).map(({telegram_id,...row}) => ({...row})) };
    }
    throw new Error("Unexpected SQL: " + q);
  }
}
function storage(sql) { return { sql }; }

test("production Meteor wallet snapshot survives a new store instance", () => {
  const sql = new PersistentMemorySql();
  sql.wallets.set("123456789", { balance: 250, updated_at: 1795710000000 });
  sql.transactions.push(
    { id:"tx-2",telegram_id:"123456789",kind:"purchase",amount:50,balance_after:250,status:"completed",provider:"telegram_stars",created_at:1795710002000 },
    { id:"tx-1",telegram_id:"123456789",kind:"purchase",amount:200,balance_after:200,status:"completed",provider:"telegram_stars",created_at:1795710001000 }
  );

  const firstInstance = readMeteorWalletSnapshot(storage(sql), "123456789", 1795710003000);
  const recreatedInstance = readMeteorWalletSnapshot(storage(sql), "123456789", 1795710004000);

  assert.equal(firstInstance.balance, 250);
  assert.equal(recreatedInstance.balance, 250);
  assert.equal(recreatedInstance.updatedAt, 1795710000000);
  assert.deepEqual(recreatedInstance.transactions.map(x => x.id), ["tx-2","tx-1"]);
});

test("wallet snapshot is isolated per Telegram account", () => {
  const sql = new PersistentMemorySql();
  sql.wallets.set("123456789", { balance: 250, updated_at: 1795710000000 });
  const other = readMeteorWalletSnapshot(storage(sql), "987654321", 1795710005000);
  assert.equal(other.balance, 0);
  assert.deepEqual(other.transactions, []);
});

test("read helper rejects invalid account identifiers", () => {
  const sql = new PersistentMemorySql();
  assert.throws(() => readMeteorWalletSnapshot(storage(sql), "not-a-user"), TypeError);
});
