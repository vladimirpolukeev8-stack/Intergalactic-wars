/**
 * Test-only Telegram Bot API contract fixtures for Telegram Stars.
 *
 * This module builds and inspects request/update shapes only. It has no
 * network transport, bot token, invoice method, or production side effects.
 */

const MAX_QUERY_ID = 128;

export function buildMockAnswerPreCheckoutQuery(queryId, validation) {
  if (typeof queryId !== "string" || queryId.length < 1 || queryId.length > MAX_QUERY_ID) {
    throw new TypeError("Invalid pre_checkout_query id");
  }
  if (!validation || typeof validation.ok !== "boolean") {
    throw new TypeError("A validation result is required");
  }
  if (validation.ok) {
    return {
      method: "answerPreCheckoutQuery",
      payload: { pre_checkout_query_id: queryId, ok: true },
    };
  }
  return {
    method: "answerPreCheckoutQuery",
    payload: {
      pre_checkout_query_id: queryId,
      ok: false,
      error_message: "Payment details could not be verified",
    },
  };
}

export function readMockSuccessfulPaymentUpdate(update) {
  if (!update || typeof update !== "object" || Array.isArray(update)) {
    return { ok: false, reason: "invalid_update" };
  }
  const message = update.message;
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return { ok: false, reason: "message_missing" };
  }
  const payment = message.successful_payment;
  if (!payment || typeof payment !== "object" || Array.isArray(payment)) {
    return { ok: false, reason: "successful_payment_missing" };
  }
  return { ok: true, message };
}

/**
 * Executes only against an explicitly supplied in-memory mock. There is no
 * default fetch/network implementation and no support for invoice methods.
 */
export async function runMockTelegramBotApiContract(request, mockTransport) {
  if (!request || request.method !== "answerPreCheckoutQuery" ||
      !request.payload || typeof request.payload !== "object") {
    throw new TypeError("Unsupported mock Bot API method");
  }
  if (typeof mockTransport !== "function") {
    throw new TypeError("An in-memory mock transport is required");
  }
  const result = await mockTransport(request.method, structuredClone(request.payload));
  if (!result || result.ok !== true) {
    return { ok: false, reason: "mock_api_rejected" };
  }
  return { ok: true, method: request.method };
}
