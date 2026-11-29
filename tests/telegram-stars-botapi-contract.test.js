import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMockAnswerPreCheckoutQuery,
  readMockSuccessfulPaymentUpdate,
  runMockTelegramBotApiContract,
} from "../src/telegram-stars-botapi-contract.js";

test("builds Telegram answerPreCheckoutQuery success contract", () => {
  assert.deepEqual(buildMockAnswerPreCheckoutQuery("query-123", { ok: true }), {
    method: "answerPreCheckoutQuery",
    payload: { pre_checkout_query_id: "query-123", ok: true },
  });
});

test("builds a generic rejection without exposing internal validation details", () => {
  assert.deepEqual(buildMockAnswerPreCheckoutQuery("query-123", { ok: false, reason: "amount_mismatch" }), {
    method: "answerPreCheckoutQuery",
    payload: {
      pre_checkout_query_id: "query-123",
      ok: false,
      error_message: "Payment details could not be verified",
    },
  });
});

test("rejects unsupported methods and refuses to run without explicit mock transport", async () => {
  await assert.rejects(
    runMockTelegramBotApiContract({ method: "createInvoiceLink", payload: {} }, async () => ({ ok: true })),
    /Unsupported mock Bot API method/,
  );
  await assert.rejects(
    runMockTelegramBotApiContract(buildMockAnswerPreCheckoutQuery("q", { ok: true })),
    /in-memory mock transport/,
  );
});

test("sends only the contract payload to the injected in-memory mock", async () => {
  const seen = [];
  const request = buildMockAnswerPreCheckoutQuery("query-456", { ok: true });
  const result = await runMockTelegramBotApiContract(request, async (method, payload) => {
    seen.push({ method, payload });
    return { ok: true, result: true };
  });
  assert.deepEqual(result, { ok: true, method: "answerPreCheckoutQuery" });
  assert.deepEqual(seen, [{
    method: "answerPreCheckoutQuery",
    payload: { pre_checkout_query_id: "query-456", ok: true },
  }]);
});

test("handles mocked Bot API rejection", async () => {
  const request = buildMockAnswerPreCheckoutQuery("query-789", { ok: true });
  assert.deepEqual(
    await runMockTelegramBotApiContract(request, async () => ({ ok: false, description: "mock rejection" })),
    { ok: false, reason: "mock_api_rejected" },
  );
});

test("extracts successful_payment only from a valid Telegram update shape", () => {
  const message = {
    from: { id: 123456789 },
    date: 1795710000,
    successful_payment: {
      currency: "XTR",
      total_amount: 75,
      invoice_payload: "TEST_ONLY:meteor-order:1",
      telegram_payment_charge_id: "mock-charge",
    },
  };
  assert.deepEqual(readMockSuccessfulPaymentUpdate({ update_id: 1, message }), { ok: true, message });
  assert.deepEqual(readMockSuccessfulPaymentUpdate({ update_id: 1, message: {} }), {
    ok: false, reason: "successful_payment_missing",
  });
  assert.deepEqual(readMockSuccessfulPaymentUpdate(null), {
    ok: false, reason: "invalid_update",
  });
});
