/**
 * Isolated server-route handler for Telegram Stars test fixtures.
 *
 * This handler is deliberately NOT mounted in src/index.js. Tests invoke it
 * directly with an in-memory MeteorStarsSandbox. It has no production DB,
 * bot token, network transport, invoice creation, or live-payment capability.
 */
import { buildMockAnswerPreCheckoutQuery, runMockTelegramBotApiContract,
  readMockSuccessfulPaymentUpdate } from "./telegram-stars-botapi-contract.js";

const PREFIX = "/__test/telegram-stars/";

function json(body, status = 200) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export async function handleMeteorStarsTestRoute(request, sandbox, mockTransport) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(PREFIX)) return null;
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!sandbox || typeof sandbox.validatePreCheckout !== "function" ||
      typeof sandbox.settleSuccessfulPayment !== "function") {
    return json({ ok: false, error: "test_sandbox_required" }, 503);
  }

  const raw = await request.text();
  if (raw.length > 32768) return json({ ok: false, error: "payload_too_large" }, 413);
  let body;
  try { body = JSON.parse(raw); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      typeof body.orderId !== "string" || !/^[0-9]{1,12}$/.test(body.orderId)) {
    return json({ ok: false, error: "invalid_test_order" }, 400);
  }

  if (url.pathname === PREFIX + "pre-checkout") {
    const validation = sandbox.validatePreCheckout(body.query, body.orderId);
    if (!body.query || typeof body.query.id !== "string") {
      return json({ ok: false, error: "invalid_pre_checkout_query" }, 400);
    }
    let apiResult;
    try {
      const contract = buildMockAnswerPreCheckoutQuery(body.query.id, validation);
      apiResult = await runMockTelegramBotApiContract(contract, mockTransport);
    } catch {
      return json({ ok: false, error: "mock_bot_api_unavailable" }, 503);
    }
    return json({
      ok: validation.ok && apiResult.ok,
      stage: "pre_checkout",
      validation: validation.ok ? "accepted" : "rejected",
      mockBotApi: apiResult.ok ? "accepted" : "rejected",
    }, validation.ok && apiResult.ok ? 200 : 422);
  }

  if (url.pathname === PREFIX + "successful-payment") {
    const extracted = readMockSuccessfulPaymentUpdate(body.update);
    if (!extracted.ok) return json({ ok: false, stage: "successful_payment", error: extracted.reason }, 400);
    const settled = sandbox.settleSuccessfulPayment(extracted.message, body.orderId);
    if (!settled.ok) return json({ ok: false, stage: "successful_payment", error: settled.reason }, 422);
    return json({
      ok: true,
      stage: "successful_payment",
      duplicate: settled.duplicate,
      credited: settled.credited,
      ...(Number.isSafeInteger(settled.balance) ? { testBalance: settled.balance } : {}),
    });
  }

  return json({ ok: false, error: "test_route_not_found" }, 404);
}
