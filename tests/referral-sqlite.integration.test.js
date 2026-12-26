import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { AccountStore } from "../src/index.js";
import {
  createMeteorOrder,
  settleMeteorPayment,
  refundMeteorPayment,
} from "../src/meteor-stars-orders.js";
import { findMeteorPack } from "../src/meteor-stars-packs.js";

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
  params.set("hash", [...hash].map(byte => byte.toString(16).padStart(2, "0")).join(""));
  return params.toString();
}

function payment(order, chargeId) {
  return {
    date: Math.floor(Date.now() / 1000),
    from: { id: Number(order.telegramId) },
    successful_payment: {
      currency: "XTR",
      total_amount: order.starsAmount,
      invoice_payload: order.payload,
      telegram_payment_charge_id: chargeId,
    },
  };
}

test("signed Telegram start_param, referral rewards, SQLite accounting and chargeback recovery work end-to-end", async (t) => {
  const storage = new SqliteDurableObjectStorage();
  t.after(() => storage.close());

  const accountStore = new AccountStore({ storage }, {});
  const botToken = "123456789:integration-test-token";
  let internalError = null;
  const env = {
    TELEGRAM_BOT_TOKEN: botToken,
    ACCOUNT_STORE: {
      idFromName: () => "global-account-store",
      get: () => ({
        fetch: async (input, init) => {
          try {
            return await accountStore.fetch(new Request(input, init));
          } catch (error) {
            internalError = error;
            throw error;
          }
        },
      }),
    },
  };

  async function authenticate(id, firstName, startParam = "") {
    const initData = await makeSignedTelegramInitData(botToken, {
      id: Number(id),
      first_name: firstName,
      username: "test_" + id,
    }, startParam);
    const response = await worker.fetch(new Request("https://worker.test/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ initData }),
    }), env);
    assert.equal(response.status, 200, internalError?.stack || "Telegram auth returned HTTP " + response.status);
    return response.json();
  }

  const inviterId = "910000001";
  const friendOneId = "910000002";
  const friendTwoId = "910000003";
  const inviter = await authenticate(inviterId, "Inviter");
  assert.ok(inviter.referralCode);
  assert.equal(inviter.isNew, true);

  const friendOne = await authenticate(friendOneId, "Friend One", inviter.referralCode);
  assert.equal(friendOne.isNew, true);

  assert.equal(Number(storage.sql.exec("SELECT amount FROM referral_pending_rewards WHERE telegram_id=? AND currency='coins' AND claimed_at=0", inviterId).toArray()[0].amount), 3000);

  const firstOrder = createMeteorOrder(storage, {
    telegramId: friendOneId,
    pack: findMeteorPack("meteor_50"),
  });
  const firstSettlement = settleMeteorPayment(storage, {
    payload: firstOrder.payload,
    message: payment(firstOrder, "integration-charge-one"),
  });
  assert.equal(firstSettlement.ok, true);
  assert.equal(firstSettlement.referralReward.bonus, 5);
  assert.equal(firstSettlement.referralReward.pending, true);
  const claimRequest = () => accountStore.fetch(new Request("https://account.internal/social/referrals/claim", { method: "POST", headers: { authorization: "Bearer " + inviter.token } }));
  const firstClaimResponse = await claimRequest();
  assert.equal(firstClaimResponse.status, 200);
  assert.deepEqual(await firstClaimResponse.json(), { claimed: true, coins: 3000, meteors: 5 });
  const repeatedClaimResponse = await claimRequest();
  assert.equal(repeatedClaimResponse.status, 200);
  assert.deepEqual(await repeatedClaimResponse.json(), { claimed: false, coins: 0, meteors: 0 });

  // Simulate the inviter spending the complete referral bonus before refund.
  storage.sql.exec(
    "UPDATE meteor_wallets SET balance=0 WHERE telegram_id=?",
    inviterId
  );
  const refunded = refundMeteorPayment(storage, {
    payload: firstOrder.payload,
    message: {
      date: Math.floor(Date.now() / 1000),
      from: { id: Number(friendOneId) },
      refunded_payment: {
        currency: "XTR",
        total_amount: firstOrder.starsAmount,
        invoice_payload: firstOrder.payload,
        telegram_payment_charge_id: "integration-charge-one",
      },
    },
  });
  assert.equal(refunded.ok, true);
  assert.equal(refunded.referralRefund.shortfall, 5);
  assert.equal(
    Number(storage.sql.exec(
      "SELECT balance FROM referral_meteor_debts WHERE telegram_id=?",
      inviterId
    ).toArray()[0].balance),
    5
  );

  // A later self-funded purchase must first recover the outstanding chargeback.
  const personalOrder = createMeteorOrder(storage, {
    telegramId: inviterId,
    pack: findMeteorPack("meteor_10"),
  });
  const personalSettlement = settleMeteorPayment(storage, {
    payload: personalOrder.payload,
    message: payment(personalOrder, "integration-charge-two"),
  });
  assert.equal(personalSettlement.debtRecovery.withheld, 5);
  assert.equal(personalSettlement.balance, 5);
  assert.equal(
    Number(storage.sql.exec(
      "SELECT balance FROM referral_meteor_debts WHERE telegram_id=?",
      inviterId
    ).toArray()[0].balance),
    0
  );

  // If the personal purchase that repaid part of the chargeback is itself
  // refunded, its recovered amount must return to the debt, not be charged
  // a second time from unrelated future wallet credits.
  const personalRefund = refundMeteorPayment(storage, {
    payload: personalOrder.payload,
    message: {
      date: Math.floor(Date.now() / 1000),
      from: { id: Number(inviterId) },
      refunded_payment: {
        currency: "XTR",
        total_amount: personalOrder.starsAmount,
        invoice_payload: personalOrder.payload,
        telegram_payment_charge_id: "integration-charge-two",
      },
    },
  });
  assert.equal(personalRefund.ok, true);
  assert.equal(personalRefund.referralDebtRestored, 10);
  assert.equal(personalRefund.debited, 5);
  assert.equal(personalRefund.shortfall, 0);
  assert.equal(personalRefund.balance, 0);
  assert.equal(
    Number(storage.sql.exec(
      "SELECT balance FROM referral_meteor_debts WHERE telegram_id=?",
      inviterId
    ).toArray()[0].balance),
    5
  );

  // A later referral bonus also contributes to debt recovery.
  const friendTwo = await authenticate(friendTwoId, "Friend Two", inviter.referralCode);
  assert.equal(friendTwo.isNew, true);
  const secondOrder = createMeteorOrder(storage, {
    telegramId: friendTwoId,
    pack: findMeteorPack("meteor_100"),
  });
  const secondSettlement = settleMeteorPayment(storage, {
    payload: secondOrder.payload,
    message: payment(secondOrder, "integration-charge-three"),
  });
  assert.equal(secondSettlement.referralReward.bonus, 10);
  assert.equal(secondSettlement.referralReward.pending, true);
  const secondClaimResponse = await claimRequest();
  const secondClaim = await secondClaimResponse.json();
  assert.deepEqual(secondClaim, { claimed: true, coins: 3000, meteors: 10 });
  assert.equal(Number(storage.sql.exec("SELECT balance FROM meteor_wallets WHERE telegram_id=?", inviterId).toArray()[0].balance), 5);

  // Refunding a purchase whose bonus had repaid old debt must restore that
  // debt while also clawing back only the Meteors actually credited.
  const secondRefund = refundMeteorPayment(storage, {
    payload: secondOrder.payload,
    message: {
      date: Math.floor(Date.now() / 1000),
      from: { id: Number(friendTwoId) },
      refunded_payment: {
        currency: "XTR",
        total_amount: secondOrder.starsAmount,
        invoice_payload: secondOrder.payload,
        telegram_payment_charge_id: "integration-charge-three",
      },
    },
  });
  assert.equal(secondRefund.ok, true);
  assert.equal(secondRefund.referralRefund.debited, 5);
  assert.equal(secondRefund.referralRefund.debtRestored, 5);
  assert.equal(secondRefund.balance, 0);
  assert.equal(
    Number(storage.sql.exec(
      "SELECT balance FROM referral_meteor_debts WHERE telegram_id=?",
      inviterId
    ).toArray()[0].balance),
    5
  );

  // A third invitee's bonus pays the restored chargeback exactly once.
  const friendThreeId = "910000004";
  const friendThree = await authenticate(friendThreeId, "Friend Three", inviter.referralCode);
  assert.equal(friendThree.isNew, true);
  const thirdOrder = createMeteorOrder(storage, {
    telegramId: friendThreeId,
    pack: findMeteorPack("meteor_100"),
  });
  const thirdSettlement = settleMeteorPayment(storage, {
    payload: thirdOrder.payload,
    message: payment(thirdOrder, "integration-charge-four"),
  });
  assert.equal(thirdSettlement.referralReward.bonus, 10);
  assert.equal(thirdSettlement.referralReward.pending, true);
  const thirdClaimResponse = await claimRequest();
  const thirdClaim = await thirdClaimResponse.json();
  assert.deepEqual(thirdClaim, { claimed: true, coins: 3000, meteors: 10 });

  const inviterWallet = storage.sql.exec(
    "SELECT balance FROM meteor_wallets WHERE telegram_id=?",
    inviterId
  ).toArray()[0];
  assert.equal(Number(inviterWallet.balance), 5);
  assert.equal(storage.sql.exec(
    "SELECT telegram_id FROM referral_meteor_debts WHERE telegram_id=?",
    inviterId
  ).toArray().length, 0);

  const statsResponse = await accountStore.fetch(new Request(
    "https://account.internal/social/referrals",
    { headers: { authorization: "Bearer " + inviter.token } }
  ));
  assert.equal(statsResponse.status, 200);
  const stats = await statsResponse.json();
  assert.equal(stats.inviteCount, 3);
  assert.equal(stats.registrationCoins, 0);
  assert.equal(stats.meteorMeteors, 0);
  assert.equal(stats.meteorDebt, 0);

  const recoveryRows = storage.sql.exec(
    "SELECT provider,amount FROM meteor_transactions WHERE telegram_id=? AND kind='referral_debt_recovery' ORDER BY created_at,provider",
    inviterId
  ).toArray();
  assert.deepEqual(
    recoveryRows.map(row => [row.provider, Number(row.amount)]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ["purchase_referral_debt_recovery", -5],
      ["referral_bonus_debt_recovery", -5],
      ["referral_bonus_debt_recovery", -5],
    ]
  );
  const recoveryReversal = storage.sql.exec(
    "SELECT amount,provider FROM meteor_transactions WHERE telegram_id=? AND kind='referral_debt_recovery_reversal'",
    inviterId
  ).toArray();
  assert.deepEqual(recoveryReversal.map(row => [Number(row.amount), row.provider]), [
    [0, "purchase_referral_debt_recovery_refund"],
  ]);
  const referralDebtAdjustments = storage.sql.exec(
    "SELECT amount,provider,details_json FROM meteor_transactions WHERE telegram_id=? AND kind='referral_debt_adjustment'",
    inviterId
  ).toArray();
  assert.equal(referralDebtAdjustments.length, 2);
  assert.deepEqual(
    referralDebtAdjustments.map(row => JSON.parse(row.details_json)).map(d => ({
      restoredDebtRepaid: Number(d.restoredDebtRepaid),
      newDebtFromSpentBonus: Number(d.newDebtFromSpentBonus),
    })).sort((a, b) => a.restoredDebtRepaid - b.restoredDebtRepaid),
    [
      { restoredDebtRepaid: 0, newDebtFromSpentBonus: 5 },
      { restoredDebtRepaid: 5, newDebtFromSpentBonus: 0 },
    ]
  );

  const replay = settleMeteorPayment(storage, {
    payload: thirdOrder.payload,
    message: payment(thirdOrder, "integration-charge-four"),
  });
  assert.deepEqual(replay, { ok: true, duplicate: true, credited: 0 });
  const secondRefundReplay = refundMeteorPayment(storage, {
    payload: secondOrder.payload,
    message: {
      from: { id: Number(friendTwoId) },
      refunded_payment: {
        currency: "XTR",
        total_amount: secondOrder.starsAmount,
        invoice_payload: secondOrder.payload,
        telegram_payment_charge_id: "integration-charge-three",
      },
    },
  });
  assert.deepEqual(secondRefundReplay, { ok: true, duplicate: true, debited: 0 });
  const refundReplay = refundMeteorPayment(storage, {
    payload: firstOrder.payload,
    message: {
      from: { id: Number(friendOneId) },
      refunded_payment: {
        currency: "XTR",
        total_amount: firstOrder.starsAmount,
        invoice_payload: firstOrder.payload,
        telegram_payment_charge_id: "integration-charge-one",
      },
    },
  });
  assert.deepEqual(refundReplay, { ok: true, duplicate: true, debited: 0 });
});
