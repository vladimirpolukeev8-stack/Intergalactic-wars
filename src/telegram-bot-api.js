/**
 * Minimal Telegram Bot API transport used by the Worker.
 *
 * The bot token is only ever read from the Worker environment. Errors never
 * include the token or the raw response body.
 */

const DEFAULT_TIMEOUT_MS = 8000;

export async function callTelegramApi(token, method, payload, { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof token !== "string" || token.length < 10) throw new TypeError("Telegram bot token is required");
  if (typeof method !== "string" || !/^[A-Za-z]{1,64}$/.test(method)) throw new TypeError("Invalid Telegram method");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload ?? {}),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.ok !== true) {
      const description = typeof data?.description === "string" ? data.description.slice(0, 120) : "HTTP " + response.status;
      const error = new Error("Telegram " + method + " failed: " + description);
      error.transient = response.status === 429 || response.status >= 500;
      throw error;
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

export function buildMeteorInvoicePayload(order) {
  if (!order || typeof order !== "object") throw new TypeError("Invalid Meteor order");
  const meteors = Number(order.meteors);
  const starsAmount = Number(order.starsAmount);
  if (!Number.isSafeInteger(meteors) || meteors <= 0) throw new TypeError("Invalid Meteor amount");
  if (!Number.isSafeInteger(starsAmount) || starsAmount <= 0) throw new TypeError("Invalid Star price");
  if (typeof order.payload !== "string" || !order.payload) throw new TypeError("Invalid order payload");
  return {
    title: meteors + " Метеоров",
    description: "Пополнение кошелька Intergalactic Wars",
    payload: order.payload,
    // Telegram Stars invoices are paid in XTR and must not use a payment
    // provider; Bot API requires the field with an empty value for Stars.
    provider_token: "",
    currency: "XTR",
    prices: [{ label: meteors + " Метеоров", amount: starsAmount }],
  };
}

export async function createMeteorInvoiceLink(token, order, options) {
  return callTelegramApi(token, "createInvoiceLink", buildMeteorInvoicePayload(order), options);
}

export async function answerPreCheckoutQuery(token, queryId, ok, errorMessage, options) {
  if (typeof queryId !== "string" || !queryId) throw new TypeError("Invalid pre-checkout query id");
  const payload = { pre_checkout_query_id: queryId, ok: ok === true };
  if (!payload.ok) payload.error_message = errorMessage || "Не удалось проверить платёж";
  return callTelegramApi(token, "answerPreCheckoutQuery", payload, options);
}

export async function refundMeteorStarsPayment(token, telegramPaymentChargeId, userId, options) {
  if (typeof telegramPaymentChargeId !== "string" || !telegramPaymentChargeId) {
    throw new TypeError("Invalid Telegram payment charge id");
  }
  if (!/^[0-9]{1,24}$/.test(String(userId ?? ""))) throw new TypeError("Invalid Telegram user id");
  return callTelegramApi(token, "refundStarPayment", {
    telegram_payment_charge_id: telegramPaymentChargeId,
    user_id: String(userId),
  }, options);
}
