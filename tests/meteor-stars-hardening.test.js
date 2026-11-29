import test from "node:test";
import assert from "node:assert/strict";
import {
  verifyTelegramWebhookSecret,
  transitionMeteorTestOrder,
  reconcileMeteorTestLedger,
  classifyMeteorTestFailure,
} from "../src/meteor-stars-hardening.js";

test("stage 1: webhook secret header is required and compared exactly", () => {
  const good = new Request("https://worker.test/webhook", {
    headers: { "X-Telegram-Bot-Api-Secret-Token": "valid_test_secret-123" },
  });
  const missing = new Request("https://worker.test/webhook");
  const wrong = new Request("https://worker.test/webhook", {
    headers: { "X-Telegram-Bot-Api-Secret-Token": "valid_test_secret-124" },
  });
  assert.equal(verifyTelegramWebhookSecret(good, "valid_test_secret-123"), true);
  assert.equal(verifyTelegramWebhookSecret(missing, "valid_test_secret-123"), false);
  assert.equal(verifyTelegramWebhookSecret(wrong, "valid_test_secret-123"), false);
  assert.equal(verifyTelegramWebhookSecret(good, ""), false);
  assert.equal(verifyTelegramWebhookSecret(good, "bad secret with spaces"), false);
});

test("stage 2: order cancellation only applies to pending orders", () => {
  const pending = { id: "test-1", status: "pending" };
  const cancelled = transitionMeteorTestOrder(pending, "cancel", 1795710000000);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.order.status, "cancelled");
  assert.equal(pending.status, "pending", "transition must not mutate the input");
  assert.equal(transitionMeteorTestOrder(cancelled.order, "cancel", 1795710001000).duplicate, true);
  assert.deepEqual(transitionMeteorTestOrder({ id: "test-2", status: "settled" }, "cancel", 1795710000000),
    { ok: false, reason: "order_not_cancellable" });
});

test("stage 3: refund requires settled order and is idempotent", () => {
  const pending = { id: "test-1", status: "pending" };
  const settled = { id: "test-1", status: "settled", settledAt: 1795710000000 };
  assert.deepEqual(transitionMeteorTestOrder(pending, "refund", 1795710001000),
    { ok: false, reason: "order_not_refundable" });
  const refunded = transitionMeteorTestOrder(settled, "refund", 1795710002000);
  assert.equal(refunded.ok, true);
  assert.equal(refunded.order.status, "refunded");
  assert.equal(transitionMeteorTestOrder(refunded.order, "refund", 1795710003000).duplicate, true);
  assert.equal(transitionMeteorTestOrder(refunded.order, "cancel", 1795710003000).ok, false);
});

test("stage 4: recovery reconciliation detects ledger and wallet drift", () => {
  const rows = [
    { meteors: 50, balance_after: 50 },
    { meteors: 100, balance_after: 150 },
  ];
  assert.deepEqual(reconcileMeteorTestLedger(150, rows),
    { ok: true, balance: 150, transactionCount: 2 });
  assert.equal(reconcileMeteorTestLedger(149, rows).reason, "wallet_balance_mismatch");
  assert.equal(reconcileMeteorTestLedger(150, [
    { meteors: 50, balance_after: 49 },
  ]).reason, "transaction_balance_mismatch");
  assert.equal(reconcileMeteorTestLedger(-1, []).ok, false);
});

test("stage 4: transient failures are retryable but permanent failures are not", () => {
  assert.equal(classifyMeteorTestFailure({ status: 429 }).retryable, true);
  assert.equal(classifyMeteorTestFailure({ status: 503 }).retryable, true);
  assert.equal(classifyMeteorTestFailure({ networkError: true }).retryable, true);
  assert.equal(classifyMeteorTestFailure({ status: 400 }).retryable, false);
  assert.equal(classifyMeteorTestFailure({ status: 401 }).retryAfter, "never");
});
