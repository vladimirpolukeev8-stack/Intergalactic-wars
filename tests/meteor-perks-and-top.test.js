import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { AccountStore } from "../src/index.js";
import {
  buyMeteorSubscription,
  claimMeteorSubscriptionDaily,
} from "../src/meteor-perks.js";

class SqliteDurableObjectStorage {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.sql = {
      exec: (query, ...values) => {
        const sql = String(query).trim();
        if (values.length === 0 && sql.includes(";")) {
          this.db.exec(sql);
          return { toArray: () => [], rowsWritten: 0 };
        }
        if (/^(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(sql)) {
          const rows = this.db.prepare(sql).all(...values);
          return { toArray: () => rows, rowsWritten: 0 };
        }
        const result = this.db.prepare(sql).run(...values);
        return { toArray: () => [], rowsWritten: Number(result.changes) };
      },
    };
  }

  transactionSync(callback) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.db.close();
  }
}

async function makeSignedTelegramInitData(botToken, user, startParam = "") {
  const params = new URLSearchParams();
  params.set("auth_date", String(Math.floor(Date.now() / 1000)));
  params.set("user", JSON.stringify(user));
  if (startParam) params.set("start_param", startParam);

  const dataCheckString = [...params.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => key + "=" + value)
    .join("\n");

  const encoder = new TextEncoder();
  const hmacKey = await crypto.subtle.importKey(
    "raw", encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const secret = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(botToken));
  const dataKey = await crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const hash = new Uint8Array(await crypto.subtle.sign(
    "HMAC", dataKey, encoder.encode(dataCheckString)
  ));
  params.set("hash", [...hash].map(b => b.toString(16).padStart(2, "0")).join(""));
  return params.toString();
}

function makeEnv(accountStore, botToken) {
  return {
    TELEGRAM_BOT_TOKEN: botToken,
    ACCOUNT_STORE: {
      idFromName: () => "global-account-store",
      get: () => ({
        fetch: (input, init) => accountStore.fetch(new Request(input, init)),
      }),
    },
  };
}

test("new accounts start with 0 MMR and /api/social/top returns all-time leaderboards with players", async (t) => {
  const storage = new SqliteDurableObjectStorage();
  t.after(() => storage.close());
  const accountStore = new AccountStore({ storage }, {});
  const botToken = "99887766:test-token";
  const env = makeEnv(accountStore, botToken);

  const initA = await makeSignedTelegramInitData(botToken, { id: 8100001, first_name: "Alpha", username: "alpha" });
  const authA = await worker.fetch(new Request("https://worker.test/api/auth/telegram", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: initA }),
  }), env).then(r => r.json());
  assert.ok(authA.token);

  const profA = await worker.fetch(new Request("https://worker.test/api/profile", {
    headers: { authorization: "Bearer " + authA.token },
  }), env).then(r => r.json());
  assert.equal(profA.profile.rating, 0);

  const identRes = await accountStore.fetch(new Request("https://account.internal/ranked/identities", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userIds: ["8100001"] }),
  })).then(r => r.json());
  assert.equal(identRes.identities[0].rating, 0);

  // Seed legacy / all-time stats (not tied to monthly season_ratings)
  const storedProf = JSON.parse(storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", "8100001").toArray()[0].data_json);
  storedProf.playSeconds = 7200;
  storedProf.team = ["kael", "vega", "dorn"]; storedProf.heroStats = { kael: { wins: 5, matches: 8, mmr: 120 }, kratos: { wins: 19, matches: 24, mmr: 420 } };
  storedProf.rating = 1450;
  storage.sql.exec("UPDATE profiles SET data_json=? WHERE telegram_id=?", JSON.stringify(storedProf), "8100001");
  storage.sql.exec(
    "INSERT OR REPLACE INTO ranked_ratings (user_id,rating,wins,losses,matches,updated_at) VALUES (?,?,?,?,?,?)",
    "8100001", 1620, 12, 3, 15, Date.now()
  );

  for (const board of ["mmr", "character", "hours"]) {
    const topRes = await worker.fetch(new Request("https://worker.test/api/social/top?board=" + board, {
      headers: { authorization: "Bearer " + authA.token },
    }), env);
    assert.equal(topRes.status, 200);
    const data = await topRes.json();
    assert.equal(data.allTime, true);
    assert.ok(Array.isArray(data.players) && data.players.length === 1);
    assert.ok(data.boards && data.boards[board].length === 1);
    if (board === "mmr") {
      assert.equal(data.players[0].rating, 1620);
      assert.equal(data.players[0].wins, 12);
    } else if (board === "character") {
      assert.equal(data.players[0].characterId, "kratos");
      assert.equal(data.players[0].wins, 19);
      assert.equal(data.players[0].matches, 24);
    } else {
      assert.equal(data.players[0].seconds, 7200);
    }
  }
});

test("Meteor weekly/monthly subscriptions and daily reward claims work server-side and guard duplicate claims", async (t) => {
  const storage = new SqliteDurableObjectStorage();
  t.after(() => storage.close());
  const accountStore = new AccountStore({ storage }, {});
  const botToken = "99887766:sub-token";
  const env = makeEnv(accountStore, botToken);

  const init = await makeSignedTelegramInitData(botToken, { id: 8200001, first_name: "SubUser", username: "sub_user" });
  const auth = await worker.fetch(new Request("https://worker.test/api/auth/telegram", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: init }),
  }), env).then(r => r.json());

  // Cannot buy without Meteors
  const poorBuy = await worker.fetch(new Request("https://worker.test/api/meteors/subscriptions/buy", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + auth.token },
    body: JSON.stringify({ planId: "weekly_pass" }),
  }), env);
  assert.equal(poorBuy.status, 409);

  // Fund Meteor wallet and buy both weekly (75) and monthly (250) passes
  const day1 = Date.now();
  storage.sql.exec("INSERT OR REPLACE INTO meteor_wallets (telegram_id,balance,updated_at) VALUES (?,?,?)", "8200001", 400, day1);

  const weeklyBuy = buyMeteorSubscription(storage, { telegramId: "8200001", planId: "weekly_pass", now: day1 });
  assert.equal(weeklyBuy.ok, true);
  assert.equal(weeklyBuy.balance, 325);
  assert.equal(weeklyBuy.profile.coins, 200 + 2000);
  assert.equal(weeklyBuy.profile.crystals, 1200 + 500);

  const monthlyBuy = buyMeteorSubscription(storage, { telegramId: "8200001", planId: "monthly_pass", now: day1 });
  assert.equal(monthlyBuy.ok, true);
  assert.equal(monthlyBuy.balance, 75);
  assert.equal(monthlyBuy.profile.coins, 200 + 2000 + 8000);
  assert.equal(monthlyBuy.profile.crystals, 1200 + 500 + 2000);

  // Claim day 1 for weekly pass via API
  const claimRes = await worker.fetch(new Request("https://worker.test/api/meteors/subscriptions/claim", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + auth.token },
    body: JSON.stringify({ planId: "weekly_pass" }),
  }), env);
  assert.equal(claimRes.status, 200);
  const claimed1 = await claimRes.json();
  assert.equal(claimed1.coinsAdded, 500);
  assert.equal(claimed1.crystalsAdded, 125);
  assert.equal(claimed1.meteorsAdded, 10);
  assert.equal(claimed1.balance, 85);

  // Second claim on the same day for weekly_pass fails (already claimed today)
  const replayClaim = await worker.fetch(new Request("https://worker.test/api/meteors/subscriptions/claim", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + auth.token },
    body: JSON.stringify({ planId: "weekly_pass" }),
  }), env);
  assert.equal(replayClaim.status, 409);

  // Next day MSK claim succeeds for both weekly & monthly passes
  const day2 = day1 + 24 * 60 * 60 * 1000;
  const nextClaim = claimMeteorSubscriptionDaily(storage, { telegramId: "8200001", planId: "", now: day2 });
  assert.equal(nextClaim.ok, true);
  assert.equal(nextClaim.coinsAdded, 500 + 1000);
  assert.equal(nextClaim.crystalsAdded, 125 + 500);
  assert.equal(nextClaim.meteorsAdded, 20);
  assert.equal(nextClaim.balance, 105);
});

test("clan capacity can be expanded with Meteors by leadership and raises memberLimit above 50", async (t) => {
  const storage = new SqliteDurableObjectStorage();
  t.after(() => storage.close());
  const accountStore = new AccountStore({ storage }, {});
  const botToken = "99887766:clan-token";
  const env = makeEnv(accountStore, botToken);

  const initLeader = await makeSignedTelegramInitData(botToken, { id: 8300001, first_name: "Leader", username: "clan_lead" });
  const authLeader = await worker.fetch(new Request("https://worker.test/api/auth/telegram", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: initLeader }),
  }), env).then(r => r.json());

  const createRes = await worker.fetch(new Request("https://worker.test/api/social/clans/create", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + authLeader.token },
    body: JSON.stringify({ name: "Star Fleet", tag: "STRF", visibility: "open" }),
  }), env).then(r => r.json());
  assert.equal(createRes.ok, true);
  assert.equal(createRes.clan.memberLimit, 50);

  // Fund wallet with 30 Meteors and buy +5 slots (cost: 25)
  storage.sql.exec("INSERT OR REPLACE INTO meteor_wallets (telegram_id,balance,updated_at) VALUES (?,?,?)", "8300001", 30, Date.now());
  const expandRes = await worker.fetch(new Request("https://worker.test/api/social/clans/expand", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + authLeader.token },
    body: JSON.stringify({ packId: "clan_slots_5" }),
  }), env);
  assert.equal(expandRes.status, 200);
  const expandData = await expandRes.json();
  assert.equal(expandData.ok, true);
  assert.equal(expandData.memberLimit, 55);
  assert.equal(expandData.balance, 5);

  const socialData = await worker.fetch(new Request("https://worker.test/api/social", {
    headers: { authorization: "Bearer " + authLeader.token },
  }), env).then(r => r.json());
  assert.equal(socialData.clan.memberLimit, 55);
});

test("/api/ranked/ticket issues a valid single-use ranked ticket and declined friend requests can be re-sent", async (t) => {
  const storage = new SqliteDurableObjectStorage();
  t.after(() => storage.close());
  const accountStore = new AccountStore({ storage }, {});
  const botToken = "99887766:audit-token";
  const env = makeEnv(accountStore, botToken);

  const initA = await makeSignedTelegramInitData(botToken, { id: 8400001, first_name: "Alpha", username: "alpha_p" });
  const initB = await makeSignedTelegramInitData(botToken, { id: 8400002, first_name: "Bravo", username: "bravo_p" });
  const authA = await worker.fetch(new Request("https://worker.test/api/auth/telegram", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: initA }),
  }), env).then(r => r.json());
  const authB = await worker.fetch(new Request("https://worker.test/api/auth/telegram", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: initB }),
  }), env).then(r => r.json());

  // 1. /api/ranked/ticket must return 200 with a 1-time ticket
  const ticketRes = await worker.fetch(new Request("https://worker.test/api/ranked/ticket", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + authA.token },
    body: "{}",
  }), env);
  assert.equal(ticketRes.status, 200);
  const ticketData = await ticketRes.json();
  assert.equal(ticketData.ok, true);
  assert.ok(typeof ticketData.ticket === "string" && ticketData.ticket.length >= 40);

  const consume1 = await accountStore.fetch(new Request("https://account.internal/ticket/consume", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: ticketData.ticket }),
  }));
  assert.equal(consume1.status, 200);
  const consumedBody = await consume1.json();
  assert.equal(consumedBody.kind, "ranked");
  assert.equal(consumedBody.userId, "8400001");

  const consume2 = await accountStore.fetch(new Request("https://account.internal/ticket/consume", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: ticketData.ticket }),
  }));
  assert.equal(consume2.status, 401);

  // 2. Declined friend request can be re-sent
  const req1 = await worker.fetch(new Request("https://worker.test/api/social/friends/request", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + authA.token },
    body: JSON.stringify({ target: "bravo_p" }),
  }), env);
  assert.equal(req1.status, 200);

  const snapB = await worker.fetch(new Request("https://worker.test/api/social", {
    headers: { authorization: "Bearer " + authB.token },
  }), env).then(r => r.json());
  const reqId = snapB.incoming[0]?.requestId;
  assert.ok(reqId);

  const dec = await worker.fetch(new Request("https://worker.test/api/social/friends/respond", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + authB.token },
    body: JSON.stringify({ requestId: reqId, action: "decline" }),
  }), env);
  assert.equal(dec.status, 200);

  const req2 = await worker.fetch(new Request("https://worker.test/api/social/friends/request", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + authA.token },
    body: JSON.stringify({ target: "bravo_p" }),
  }), env);
  assert.equal(req2.status, 200);
});
