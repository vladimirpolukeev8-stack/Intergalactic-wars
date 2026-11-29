import test from "node:test";
import assert from "node:assert/strict";
import { MeteorStarsSandbox } from "../src/meteor-stars-sandbox.js";

function paymentFor(order, overrides = {}) {
  return {
    date: 1795710000,
    from: { id: Number(order.telegramId) },
    successful_payment: {
      currency: "XTR",
      total_amount: order.starsAmount,
      invoice_payload: order.payload,
      telegram_payment_charge_id: "sandbox-charge-1",
      ...overrides,
    },
  };
}

test("sandbox order payloads are explicitly test-only", () => {
  const sandbox = new MeteorStarsSandbox();
  const order = sandbox.createOrder({ telegramId: "123456789", starsAmount: 75, meteors: 50 });
  assert.match(order.payload, /^TEST_ONLY:/);
  assert.equal(order.status, "pending");
  assert.equal(sandbox.getBalance(order.telegramId), 0);
});

test("pre-checkout accepts only the matching sandbox user, XTR amount and payload", () => {
  const sandbox = new MeteorStarsSandbox();
  const order = sandbox.createOrder({ telegramId: "123456789", starsAmount: 75, meteors: 50 });
  const query = {
    id: "sandbox-query-1",
    from: { id: 123456789 },
    currency: "XTR",
    total_amount: 75,
    invoice_payload: order.payload,
  };
  assert.equal(sandbox.validatePreCheckout(query, order.id).ok, true);
  assert.equal(sandbox.validatePreCheckout({ ...query, total_amount: 74 }, order.id).ok, false);
  assert.equal(sandbox.validatePreCheckout({ ...query, currency: "RUB" }, order.id).ok, false);
  assert.equal(sandbox.validatePreCheckout({ ...query, invoice_payload: "not-the-order" }, order.id).ok, false);
  assert.equal(sandbox.validatePreCheckout({ ...query, from: { id: 987654321 } }, order.id).ok, false);
});

test("a valid sandbox payment credits the in-memory wallet exactly once", () => {
  const sandbox = new MeteorStarsSandbox();
  const order = sandbox.createOrder({ telegramId: "123456789", starsAmount: 75, meteors: 50 });
  const payment = paymentFor(order);
  assert.deepEqual(sandbox.settleSuccessfulPayment(payment, order.id), {
    ok: true, duplicate: false, credited: 50, balance: 50,
  });
  assert.deepEqual(sandbox.settleSuccessfulPayment(payment, order.id), {
    ok: true, duplicate: true, credited: 0,
  });
  assert.equal(sandbox.getBalance(order.telegramId), 50);
});

test("a second distinct charge cannot settle an already settled order", () => {
  const sandbox = new MeteorStarsSandbox();
  const order = sandbox.createOrder({ telegramId: "123456789", starsAmount: 75, meteors: 50 });
  sandbox.settleSuccessfulPayment(paymentFor(order), order.id);
  const secondCharge = paymentFor(order, { telegram_payment_charge_id: "sandbox-charge-2" });
  assert.deepEqual(sandbox.settleSuccessfulPayment(secondCharge, order.id), {
    ok: false, reason: "order_already_settled",
  });
  assert.equal(sandbox.getBalance(order.telegramId), 50);
});

test("invalid payment details never credit the sandbox wallet", () => {
  const sandbox = new MeteorStarsSandbox();
  const order = sandbox.createOrder({ telegramId: "123456789", starsAmount: 75, meteors: 50 });
  const invalid = paymentFor(order, { total_amount: 1 });
  assert.equal(sandbox.settleSuccessfulPayment(invalid, order.id).ok, false);
  assert.equal(sandbox.getBalance(order.telegramId), 0);
});

test("unknown orders and invalid order fixtures are rejected", () => {
  const sandbox = new MeteorStarsSandbox();
  assert.deepEqual(sandbox.settleSuccessfulPayment({}, "missing"), {
    ok: false, reason: "order_not_found",
  });
  assert.throws(() => sandbox.createOrder({
    telegramId: "123", starsAmount: 0, meteors: 10,
  }), TypeError);
});
