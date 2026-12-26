import test from "node:test";
import assert from "node:assert/strict";
import {
  initializeReferralStorage,
  ensureReferralCode,
  createReferralAttribution,
  grantReferralRegistrationCoins,
} from "../src/referral-rewards.js";

class MemorySql {
  constructor() {
    this.codes = new Map();
    this.attributions = new Map();
    this.rewards = new Map();
    this.profiles = new Map();
    this.economy = new Map();
    this.pending = new Map();
  }
  exec(query, ...p) {
    const q = query.replace(/\s+/g, " ").trim();
    if (q.startsWith("CREATE ")) return { toArray: () => [] };
    if (q.startsWith("SELECT code FROM referral_codes WHERE telegram_id=?")) {
      const row = [...this.codes.values()].find((x) => x.telegram_id === p[0]);
      return { toArray: () => row ? [{ code: row.code }] : [] };
    }
    if (q.startsWith("INSERT OR IGNORE INTO referral_codes")) {
      if (!this.codes.has(p[0]) && ![...this.codes.values()].some((x) => x.telegram_id === p[1])) {
        this.codes.set(p[0], { code: p[0], telegram_id: p[1], created_at: p[2] });
      }
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT telegram_id FROM referral_codes WHERE code=?")) {
      const row = this.codes.get(p[0]);
      return { toArray: () => row ? [{ telegram_id: row.telegram_id }] : [] };
    }
    if (q.startsWith("SELECT referrer_id,referral_code,created_at FROM referral_attributions")) {
      const row = this.attributions.get(p[0]);
      return { toArray: () => row ? [{ ...row }] : [] };
    }
    if (q.startsWith("INSERT OR IGNORE INTO referral_attributions")) {
      if (!this.attributions.has(p[0])) {
        this.attributions.set(p[0], { referred_id: p[0], referrer_id: p[1], referral_code: p[2], created_at: p[3] });
      }
      return { toArray: () => [] };
    }
    if (q.startsWith("SELECT referrer_id FROM referral_attributions")) {
      const row = this.attributions.get(p[0]);
      return { toArray: () => row ? [{ referrer_id: row.referrer_id }] : [] };
    }
    if (q.startsWith("SELECT id FROM referral_rewards")) {
      const row = this.rewards.get(p[0] + ":" + p[1]);
      return { toArray: () => row ? [{ id: row.id }] : [] };
    }
    if (q.startsWith("SELECT data_json FROM profiles")) {
      const row = this.profiles.get(p[0]);
      return { toArray: () => row ? [{ data_json: row.data_json }] : [] };
    }
    if (q.startsWith("INSERT INTO referral_rewards")) {
      const [id, referrer_id, referred_id, reward_type, source_id, currency, amount, created_at, details_json] = p;
      const key = reward_type + ":" + source_id;
      if (this.rewards.has(key)) throw new Error("duplicate referral reward");
      this.rewards.set(key, { id, referrer_id, referred_id, reward_type, source_id, currency, amount, created_at, details_json });
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT INTO referral_pending_rewards")) {
      const [id, telegram_id, reward_id, currency, amount, created_at] = p;
      this.pending.set(id, { id, telegram_id, reward_id, currency, amount, created_at, claimed_at: 0, cancelled_at: 0 });
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT INTO profiles")) {
      this.profiles.set(p[0], { data_json: p[1], updated_at: p[2] });
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT INTO economy_transactions")) {
      const [id, telegram_id, kind, currency, amount, balance_after, created_at, details_json] = p;
      this.economy.set(id, { id, telegram_id, kind, currency, amount, balance_after, created_at, details_json });
      return { toArray: () => [] };
    }
    throw new Error("Unhandled SQL in referral test fake: " + q);
  }
}

class MemoryStorage {
  constructor() {
    this.sql = new MemorySql();
  }
  transactionSync(callback) {
    const snapshot = structuredClone(this.sql);
    try {
      return callback();
    } catch (error) {
      this.sql = snapshot;
      throw error;
    }
  }
}

test("referral codes are stable and unique per account", () => {
  const storage = new MemoryStorage();
  initializeReferralStorage(storage);
  const first = ensureReferralCode(storage, "100000001", 1796500000000);
  const same = ensureReferralCode(storage, "100000001", 1796500000100);
  const second = ensureReferralCode(storage, "100000002", 1796500000200);
  assert.match(first, /^[A-Za-z0-9_-]{12}$/);
  assert.equal(same, first);
  assert.notEqual(second, first);
  assert.equal(storage.sql.codes.size, 2);
});

test("referral attribution is immutable and rejects self-referral or unknown codes", () => {
  const storage = new MemoryStorage();
  initializeReferralStorage(storage);
  const inviterCode = ensureReferralCode(storage, "100000001", 1796500000000);
  const otherCode = ensureReferralCode(storage, "100000003", 1796500000000);

  const first = createReferralAttribution(storage, {
    referredId: "100000002", referralCode: inviterCode, now: 1796500001000,
  });
  assert.deepEqual(first, { referrerId: "100000001", referralCode: inviterCode, created: true });

  const replay = createReferralAttribution(storage, {
    referredId: "100000002", referralCode: otherCode, now: 1796500002000,
  });
  assert.deepEqual(replay, { referrerId: "100000001", referralCode: inviterCode, created: false });
  assert.equal(storage.sql.attributions.get("100000002").referrer_id, "100000001");

  assert.equal(createReferralAttribution(storage, {
    referredId: "100000001", referralCode: inviterCode, now: 1796500003000,
  }), null);
  assert.equal(createReferralAttribution(storage, {
    referredId: "100000004", referralCode: "not-a-real-code", now: 1796500004000,
  }), null);
});

test("first registration queues exactly 3000 coins without changing the existing balance", () => {
  const storage = new MemoryStorage();
  initializeReferralStorage(storage);
  const code = ensureReferralCode(storage, "100000001", 1796500000000);
  storage.sql.profiles.set("100000001", {
    data_json: JSON.stringify({ coins: 125, crystals: 40, owned: ["kael"] }),
    updated_at: 1796500000000,
  });
  createReferralAttribution(storage, {
    referredId: "100000002", referralCode: code, now: 1796500001000,
  });

  const granted = storage.transactionSync(() => grantReferralRegistrationCoins(storage, {
    referredId: "100000002", now: 1796500002000,
  }));
  const replay = storage.transactionSync(() => grantReferralRegistrationCoins(storage, {
    referredId: "100000002", now: 1796500003000,
  }));
  const profile = JSON.parse(storage.sql.profiles.get("100000001").data_json);

  assert.equal(granted.coins, 3000);
  assert.equal(granted.pending, true);
  assert.equal(profile.coins, 125);
  assert.equal(profile.crystals, 40);
  assert.equal(replay.duplicate, true);
  assert.equal(storage.sql.rewards.size, 1);
  assert.equal(storage.sql.economy.size, 0);
  assert.equal(storage.sql.pending.size, 1);
  const row = [...storage.sql.pending.values()][0];
  assert.equal(row.telegram_id, "100000001");
  assert.equal(row.currency, "coins");
  assert.equal(row.amount, 3000);
  assert.equal(row.claimed_at, 0);
});
