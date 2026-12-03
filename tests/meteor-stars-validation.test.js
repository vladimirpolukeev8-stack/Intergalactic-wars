import test from "node:test";
import assert from "node:assert/strict";
import {
  validateMeteorStarsPreCheckout,
  normalizeMeteorStarsSuccessfulPayment,
  isMeteorStarsChargeRecorded,
} from "../src/meteor-stars-validation.js";

const order = {
  telegramId: "123456789",
  starsAmount: 75,
  payload: "meteor-test-order-001",
  status: "pending",
};

test("accepts a matching XTR pre-checkout query", () => {
  assert.deepEqual(
    validateMeteorStarsPreCheckout({
      id: "query-1",
      from: { id: 123456789 },
      currency: "XTR",
      total_amount: 75,
      invoice_payload: order.payload,
    }, order),
    { ok: true, queryId: "query-1" },
  );
});

test("rejects pre-checkout when user, currency, amount, or payload differs", () => {
  const base = {
    id: "query-1",
    from: { id: 123456789 },
    currency: "XTR",
    total_amount: 75,
    invoice_payload: order.payload,
  };
  for (const patch of [
    { from: { id: 987654321 } },
    { currency: "RUB" },
    { total_amount: 74 },
    { invoice_payload: "other-order" },
  ]) {
    assert.equal(validateMeteorStarsPreCheckout({ ...base, ...patch }, order).ok, false);
  }
});

test("normalizes a matching successful Stars payment", () => {
  const result = normalizeMeteorStarsSuccessfulPayment({
    date: 1795710000,
    from: { id: 123456789 },
    successful_payment: {
      currency: "XTR",
      total_amount: 75,
      invoice_payload: order.payload,
      telegram_payment_charge_id: "charge-unique-1",
    },
  }, order);
  assert.equal(result.ok, true);
  assert.equal(result.payment.telegramId, order.telegramId);
  assert.equal(result.payment.starsAmount, 75);
  assert.equal(result.payment.telegramPaymentChargeId, "charge-unique-1");
});

test("rejects successful payment if its user, currency, amount, payload, or charge ID is invalid", () => {
  const base = {
    from: { id: 123456789 },
    successful_payment: {
      currency: "XTR",
      total_amount: 75,
      invoice_payload: order.payload,
      telegram_payment_charge_id: "charge-unique-1",
    },
  };
  const cases = [
    { ...base, from: { id: 987654321 } },
    { ...base, successful_payment: { ...base.successful_payment, currency: "RUB" } },
    { ...base, successful_payment: { ...base.successful_payment, total_amount: 74 } },
    { ...base, successful_payment: { ...base.successful_payment, invoice_payload: "other" } },
    { ...base, successful_payment: { ...base.successful_payment, telegram_payment_charge_id: "" } },
  ];
  for (const update of cases) {
    assert.equal(normalizeMeteorStarsSuccessfulPayment(update, order).ok, false);
  }
});

test("detects an already recorded Telegram charge ID", () => {
  assert.equal(isMeteorStarsChargeRecorded("charge-1", ["charge-1", "charge-2"]), true);
  assert.equal(isMeteorStarsChargeRecorded("charge-3", ["charge-1", "charge-2"]), false);
  assert.equal(isMeteorStarsChargeRecorded("", ["charge-1"]), false);
});


test("rejects forged identity and malformed Telegram payment structures", () => {
  const valid = {
    date: 1795710000,
    from: { id: 123456789 },
    successful_payment: {
      currency: "XTR",
      total_amount: 75,
      invoice_payload: order.payload,
      telegram_payment_charge_id: "charge-auth-check",
    },
  };
  const invalidUpdates = [
    { ...valid, from: { id: "123456789x" } },
    { ...valid, from: null },
    { ...valid, successful_payment: null },
    { ...valid, successful_payment: { ...valid.successful_payment, telegram_payment_charge_id: "x".repeat(257) } },
    { ...valid, successful_payment: { ...valid.successful_payment, total_amount: Number.MAX_SAFE_INTEGER + 1 } },
  ];
  for (const update of invalidUpdates) {
    assert.equal(normalizeMeteorStarsSuccessfulPayment(update, order).ok, false);
  }
});

test("rejects pre-checkout for orders that are no longer pending", () => {
  const query = {
    id: "query-closed",
    from: { id: 123456789 },
    currency: "XTR",
    total_amount: 75,
    invoice_payload: order.payload,
  };
  for (const status of ["settled", "refunded", "cancelled"]) {
    assert.deepEqual(validateMeteorStarsPreCheckout(query, { ...order, status }), {
      ok: false, reason: "order_not_pending",
    });
  }
});
