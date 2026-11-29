import test from "node:test";
import assert from "node:assert/strict";
import { MeteorStarsSandbox } from "../src/meteor-stars-sandbox.js";
import { handleMeteorStarsTestRoute } from "../src/meteor-stars-test-route.js";

function setup() {
  const sandbox = new MeteorStarsSandbox();
  const order = sandbox.createOrder({ telegramId: "123456789", starsAmount: 75, meteors: 50 });
  const mockCalls = [];
  const mockTransport = async (method, payload) => {
    mockCalls.push({ method, payload });
    return { ok: true, result: true };
  };
  return { sandbox, order, mockCalls, mockTransport };
}

function post(path, body) {
  return new Request("https://worker.test" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function successfulUpdate(order, chargeId = "route-charge-1") {
  return {
    update_id: 1,
    message: {
      date: 1795710000,
      from: { id: Number(order.telegramId) },
      successful_payment: {
        currency: "XTR",
        total_amount: order.starsAmount,
        invoice_payload: order.payload,
        telegram_payment_charge_id: chargeId,
      },
    },
  };
}

test("pre-checkout route validates order and sends only mocked Bot API answer", async () => {
  const { sandbox, order, mockCalls, mockTransport } = setup();
  const response = await handleMeteorStarsTestRoute(post("/__test/telegram-stars/pre-checkout", {
    orderId: order.id,
    query: {
      id: "query-route-1",
      from: { id: 123456789 },
      currency: "XTR",
      total_amount: 75,
      invoice_payload: order.payload,
    },
  }), sandbox, mockTransport);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, stage: "pre_checkout", validation: "accepted", mockBotApi: "accepted",
  });
  assert.deepEqual(mockCalls, [{
    method: "answerPreCheckoutQuery",
    payload: { pre_checkout_query_id: "query-route-1", ok: true },
  }]);
  assert.equal(sandbox.getBalance(order.telegramId), 0);
});

test("pre-checkout route rejects mismatched payment details", async () => {
  const { sandbox, order, mockCalls, mockTransport } = setup();
  const response = await handleMeteorStarsTestRoute(post("/__test/telegram-stars/pre-checkout", {
    orderId: order.id,
    query: {
      id: "query-route-2",
      from: { id: 123456789 },
      currency: "XTR",
      total_amount: 999,
      invoice_payload: order.payload,
    },
  }), sandbox, mockTransport);
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), {
    ok: false, stage: "pre_checkout", validation: "rejected", mockBotApi: "accepted",
  });
  assert.equal(mockCalls[0].payload.ok, false);
  assert.equal(sandbox.getBalance(order.telegramId), 0);
});

test("successful-payment route credits test wallet once and treats replay as duplicate", async () => {
  const { sandbox, order } = setup();
  const request = () => post("/__test/telegram-stars/successful-payment", {
    orderId: order.id, update: successfulUpdate(order),
  });
  const first = await handleMeteorStarsTestRoute(request(), sandbox);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    ok: true, stage: "successful_payment", duplicate: false, credited: 50, testBalance: 50,
  });
  for (let delivery = 0; delivery < 5; delivery += 1) {
    const replay = await handleMeteorStarsTestRoute(request(), sandbox);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), {
      ok: true, stage: "successful_payment", duplicate: true, credited: 0,
    });
  }
  // Re-delivery of the same Telegram update must never add another credit.
  assert.equal(sandbox.getBalance(order.telegramId), 50);
});

test("successful-payment route rejects forged amount and unknown order", async () => {
  const { sandbox, order } = setup();
  const bad = successfulUpdate(order);
  bad.message.successful_payment.total_amount = 1;
  const rejected = await handleMeteorStarsTestRoute(post("/__test/telegram-stars/successful-payment", {
    orderId: order.id, update: bad,
  }), sandbox);
  assert.equal(rejected.status, 422);
  assert.equal(sandbox.getBalance(order.telegramId), 0);

  const unknown = await handleMeteorStarsTestRoute(post("/__test/telegram-stars/successful-payment", {
    orderId: "999", update: successfulUpdate(order),
  }), sandbox);
  assert.equal(unknown.status, 422);
  assert.equal(sandbox.getBalance(order.telegramId), 0);
});

test("test route rejects invalid methods, malformed bodies and unknown paths", async () => {
  const { sandbox, order } = setup();
  const get = await handleMeteorStarsTestRoute(new Request("https://worker.test/__test/telegram-stars/pre-checkout"), sandbox);
  assert.equal(get.status, 405);
  const malformed = await handleMeteorStarsTestRoute(new Request("https://worker.test/__test/telegram-stars/pre-checkout", {
    method: "POST", body: "{",
  }), sandbox);
  assert.equal(malformed.status, 400);
  const unknown = await handleMeteorStarsTestRoute(post("/__test/telegram-stars/unknown", { orderId: order.id }), sandbox);
  assert.equal(unknown.status, 404);
  const unrelated = await handleMeteorStarsTestRoute(post("/api/meteors", {}), sandbox);
  assert.equal(unrelated, null);
});

test("pre-checkout route fails closed if the mock Bot API transport is unavailable", async () => {
  const { sandbox, order } = setup();
  const response = await handleMeteorStarsTestRoute(post("/__test/telegram-stars/pre-checkout", {
    orderId: order.id,
    query: {
      id: "query-route-3", from: { id: 123456789 }, currency: "XTR",
      total_amount: 75, invoice_payload: order.payload,
    },
  }), sandbox);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "mock_bot_api_unavailable" });
});


test("refund and cancellation paths are not exposed by the isolated test route", async () => {
  const { sandbox, order } = setup();
  const paymentResponse = await handleMeteorStarsTestRoute(post("/__test/telegram-stars/successful-payment", {
    orderId: order.id, update: successfulUpdate(order),
  }), sandbox);
  assert.equal(paymentResponse.status, 200);
  assert.equal(sandbox.getBalance(order.telegramId), 50);

  for (const operation of ["refund", "cancel"]) {
    const response = await handleMeteorStarsTestRoute(post("/__test/telegram-stars/" + operation, {
      orderId: order.id,
      update: successfulUpdate(order),
    }), sandbox);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { ok: false, error: "test_route_not_found" });
  }
  assert.equal(sandbox.getBalance(order.telegramId), 50);
});
