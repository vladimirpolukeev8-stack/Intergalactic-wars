import test from "node:test";
import assert from "node:assert/strict";
import { MeteorStarsSandbox } from "../src/meteor-stars-sandbox.js";
import { handleMeteorStarsTestRoute } from "../src/meteor-stars-test-route.js";

/**
 * Full isolated purchase lifecycle:
 * pending order -> validated pre-checkout -> mocked Bot API acknowledgement
 * -> successful-payment update -> one test-wallet credit -> duplicate replay.
 * No Telegram network, invoice, production database, or production wallet.
 */
test("end-to-end Stars test purchase credits the isolated wallet exactly once", async () => {
  const sandbox = new MeteorStarsSandbox();
  const order = sandbox.createOrder({
    telegramId: "123456789",
    starsAmount: 75,
    meteors: 50,
  });
  const botApiCalls = [];
  const mockTransport = async (method, payload) => {
    botApiCalls.push({ method, payload });
    return { ok: true, result: true };
  };
  const post = (path, body) => new Request("https://worker.test" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  // Stage 1: pre-checkout must validate the exact user, XTR amount and payload.
  const preCheckout = await handleMeteorStarsTestRoute(
    post("/__test/telegram-stars/pre-checkout", {
      orderId: order.id,
      query: {
        id: "e2e-query-1",
        from: { id: 123456789 },
        currency: "XTR",
        total_amount: 75,
        invoice_payload: order.payload,
      },
    }),
    sandbox,
    mockTransport
  );
  assert.equal(preCheckout.status, 200);
  assert.deepEqual(await preCheckout.json(), {
    ok: true,
    stage: "pre_checkout",
    validation: "accepted",
    mockBotApi: "accepted",
  });
  assert.deepEqual(botApiCalls, [{
    method: "answerPreCheckoutQuery",
    payload: { pre_checkout_query_id: "e2e-query-1", ok: true },
  }]);
  // A pre-checkout approval is not a payment and must not credit anything.
  assert.equal(sandbox.getBalance(order.telegramId), 0);

  // Stage 2: a successful-payment update settles the order once.
  const update = {
    update_id: 9001,
    message: {
      date: 1795710000,
      from: { id: 123456789 },
      successful_payment: {
        currency: "XTR",
        total_amount: 75,
        invoice_payload: order.payload,
        telegram_payment_charge_id: "e2e-charge-1",
      },
    },
  };
  const settle = () => handleMeteorStarsTestRoute(
    post("/__test/telegram-stars/successful-payment", {
      orderId: order.id,
      update,
    }),
    sandbox
  );

  const paid = await settle();
  assert.equal(paid.status, 200);
  assert.deepEqual(await paid.json(), {
    ok: true,
    stage: "successful_payment",
    duplicate: false,
    credited: 50,
    testBalance: 50,
  });
  assert.equal(sandbox.getBalance(order.telegramId), 50);

  // Stage 3: replaying the same Telegram charge must never credit twice.
  const replay = await settle();
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), {
    ok: true,
    stage: "successful_payment",
    duplicate: true,
    credited: 0,
  });
  assert.equal(sandbox.getBalance(order.telegramId), 50);
  assert.equal(botApiCalls.length, 1);
});
