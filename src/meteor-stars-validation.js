/**
 * Telegram Stars validation helpers for the isolated Meteor test harness.
 *
 * These functions only validate Telegram update payloads. They do not create
 * invoices, call Telegram, credit production wallets, or perform refunds.
 */

const MAX_PAYLOAD = 256;

function validTelegramId(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  return typeof value === "string" && /^[0-9]{1,24}$/.test(value);
}

function validPayload(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_PAYLOAD;
}

function validAmount(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function validateMeteorStarsPreCheckout(query, expectedOrder) {
  if (!query || typeof query !== "object" || !expectedOrder || typeof expectedOrder !== "object") {
    return { ok: false, reason: "invalid_request" };
  }
  if (expectedOrder.status !== "pending") return { ok: false, reason: "order_not_pending" };
  if (typeof query.id !== "string" || query.id.length < 1 || query.id.length > 128) {
    return { ok: false, reason: "invalid_query_id" };
  }
  if (!validTelegramId(query.from?.id) || String(query.from.id) !== String(expectedOrder.telegramId)) {
    return { ok: false, reason: "user_mismatch" };
  }
  if (query.currency !== "XTR") return { ok: false, reason: "currency_mismatch" };
  if (!validAmount(query.total_amount) || query.total_amount !== expectedOrder.starsAmount) {
    return { ok: false, reason: "amount_mismatch" };
  }
  if (!validPayload(query.invoice_payload) || query.invoice_payload !== expectedOrder.payload) {
    return { ok: false, reason: "payload_mismatch" };
  }
  return { ok: true, queryId: query.id };
}

export function normalizeMeteorStarsSuccessfulPayment(message, expectedOrder) {
  if (!message || typeof message !== "object" || !expectedOrder || typeof expectedOrder !== "object") {
    return { ok: false, reason: "invalid_request" };
  }
  const payment = message.successful_payment;
  if (!payment || typeof payment !== "object") return { ok: false, reason: "payment_missing" };
  if (!validTelegramId(message.from?.id) || String(message.from.id) !== String(expectedOrder.telegramId)) {
    return { ok: false, reason: "user_mismatch" };
  }
  if (payment.currency !== "XTR") return { ok: false, reason: "currency_mismatch" };
  if (!validAmount(payment.total_amount) || payment.total_amount !== expectedOrder.starsAmount) {
    return { ok: false, reason: "amount_mismatch" };
  }
  if (!validPayload(payment.invoice_payload) || payment.invoice_payload !== expectedOrder.payload) {
    return { ok: false, reason: "payload_mismatch" };
  }
  const chargeId = payment.telegram_payment_charge_id;
  if (typeof chargeId !== "string" || chargeId.length < 1 || chargeId.length > 256) {
    return { ok: false, reason: "charge_id_missing" };
  }
  return {
    ok: true,
    payment: {
      telegramId: String(message.from.id),
      currency: "XTR",
      starsAmount: payment.total_amount,
      payload: payment.invoice_payload,
      telegramPaymentChargeId: chargeId,
      paidAt: Number.isSafeInteger(message.date) && message.date > 0 ? message.date : null,
    },
  };
}

export function isMeteorStarsChargeRecorded(chargeId, recordedChargeIds) {
  if (typeof chargeId !== "string" || !chargeId) return false;
  if (!Array.isArray(recordedChargeIds)) return false;
  return recordedChargeIds.includes(chargeId);
}
