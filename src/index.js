import { initializeMeteorStarsTestLedger } from "./meteor-stars-test-ledger.js";
import { readJsonBody } from "./request-json.js";
import { applyCharacterCratePity } from "./character-crate-rules.js";
import {
  applyServerBattleProgression,
  applyServerLoadoutUpdate,
  evaluateServerAchievementsAndTasks,
} from "./progression-rules.js";
import { readMeteorWalletSnapshot } from "./meteor-wallet-store.js";
import { METEOR_PACKS, findMeteorPack, meteorPaymentsEnabled } from "./meteor-stars-packs.js";
import {
  initializeMeteorOrders,
  createMeteorOrder,
  findMeteorOrderByPayload,
  getMeteorOrder,
  settleMeteorPayment,
  refundMeteorPayment,
} from "./meteor-stars-orders.js";
import {
  answerPreCheckoutQuery,
  createMeteorInvoiceLink,
} from "./telegram-bot-api.js";
import { validateMeteorStarsPreCheckout } from "./meteor-stars-validation.js";
import { verifyTelegramWebhookSecret } from "./meteor-stars-hardening.js";
import {
  writeOffAllMeteorBalances,
  meteorBalanceWriteoffStatus,
} from "./meteor-balance-writeoff.js";
import { ensureReferralCode, createReferralAttribution, grantReferralRegistrationCoins, claimReferralRewards } from "./referral-rewards.js";
import { getPromoDefinition, isPromoEligible } from "./promo-codes.js";
import {
  CLAN_BASE_MEMBER_LIMIT,
  CLAN_CAPACITY_PACKS,
  METEOR_SUBSCRIPTION_PLANS,
  initializeMeteorPerksStorage,
  readMeteorSubscriptionsSnapshot,
  buyMeteorSubscription,
  claimMeteorSubscriptionDaily,
  expandClanCapacity,
} from "./meteor-perks.js";
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, upgrade",
};

const QUEUE_MODES = new Set(["ranked_duel", "boss_coop", "battle_royale"]);
const ARENA_QUEUE_TYPES = new Set(["ranked", "team", "tournament", "survival", "raid", "royale", "friend"]);

function ratingWindow(rating) {
  return Math.min(500, 100 + Math.floor(Math.max(0, rating) / 500) * 50);
}


async function verifyTelegramInitData(initData, botToken) {
  if (typeof initData !== "string" || initData.length < 1 || initData.length > 12000) throw new Error("Invalid Telegram initData");
  const params = new URLSearchParams(initData);
  const seenKeys = new Set();
  for (const [key] of params) {
    if (seenKeys.has(key)) throw new Error("Duplicate Telegram initData parameter");
    seenKeys.add(key);
  }
  const suppliedHash = params.get("hash") || "";
  const authDate = Number(params.get("auth_date") || 0);
  const now = Math.floor(Date.now() / 1000);
  if (!/^[a-f0-9]{64}$/i.test(suppliedHash) || !Number.isSafeInteger(authDate) || authDate <= 0 || authDate > now + 60 || now - authDate > 86400) throw new Error("Expired or invalid Telegram session");
  const entries = [...params.entries()].filter(([key]) => key !== "hash").sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => key + "=" + value);
  const encoder = new TextEncoder();
  const hmacKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(botToken));
  const dataKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const calculated = new Uint8Array(await crypto.subtle.sign("HMAC", dataKey, encoder.encode(entries.join("\n"))));
  const actual = [...calculated].map((v) => v.toString(16).padStart(2, "0")).join("");
  let mismatch = actual.length ^ suppliedHash.length;
  for (let i = 0; i < Math.max(actual.length, suppliedHash.length); i++) mismatch |= (actual.charCodeAt(i) || 0) ^ (suppliedHash.toLowerCase().charCodeAt(i) || 0);
  if (mismatch !== 0) throw new Error("Telegram signature verification failed");
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { user = null; }
  if (!user || !Number.isSafeInteger(Number(user.id)) || Number(user.id) <= 0) throw new Error("Telegram user is missing");
  return {
    id: String(user.id),
    username: typeof user.username === "string" ? user.username.slice(0, 64) : "",
    firstName: typeof user.first_name === "string" ? user.first_name.slice(0, 128) : "",
    lastName: typeof user.last_name === "string" ? user.last_name.slice(0, 128) : "",
    photoUrl: typeof user.photo_url === "string" ? user.photo_url.slice(0, 2048) : "",
    startParam: /^[A-Za-z0-9_-]{6,64}$/.test(params.get("start_param") || "") ? params.get("start_param") : "",
  };
}
async function accountRequest(env, path, method, body, token) {
  const id = env.ACCOUNT_STORE.idFromName("global-account-store");
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", "Bearer " + token);
  return env.ACCOUNT_STORE.get(id).fetch("https://account.internal" + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: JSON_HEADERS });
    }

    if (url.pathname === "/health") {
      let accountStore = { reachable: false };
      try {
        const probe = await accountRequest(env, "/_internal/health", "GET");
        accountStore = { reachable: probe.ok, status: probe.status, ...(await probe.json().catch(() => ({}))) };
      } catch {
        // Keep internal binding and storage diagnostics out of the public health response.
        accountStore = { reachable: false };
      }
      return Response.json(
        {
          ok: true,
          service: "intergalactic-wars-matchmaker",
          version: 5,
          telegramAccounts: true,
          telegramAuthConfigured: !!env.TELEGRAM_BOT_TOKEN,
          meteorPayments: {
            enabled: meteorPaymentsEnabled(env),
            botTokenConfigured: typeof env.TELEGRAM_BOT_TOKEN === "string" && env.TELEGRAM_BOT_TOKEN.length > 0,
            webhookSecretConfigured: typeof env.TELEGRAM_WEBHOOK_SECRET === "string" && env.TELEGRAM_WEBHOOK_SECRET.length > 0,
          },
          accountStore,
          social: { friends: true, clans: true, clanInvites: true },
          queues: {
            ranked_duel: { playersPerMatch: 2, rosterPerPlayer: 3 },
            boss_coop: { playersPerMatch: 3, rosterPerPlayer: 1 },
            battle_royale: { playersPerMatch: 6, rosterPerPlayer: 1 },
          },
        },
        { headers: JSON_HEADERS },
      );
    }


    if (url.pathname === "/api/auth/telegram" && request.method === "POST") {
      if (!env.TELEGRAM_BOT_TOKEN) return Response.json({ error: "Telegram authentication is not configured" }, { status: 503, headers: JSON_HEADERS });
      const parsed = await readJsonBody(request, 16 * 1024);
      if (!parsed.ok) return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.status, headers: JSON_HEADERS });
      let user;
      try {
        user = await verifyTelegramInitData(parsed.value?.initData, env.TELEGRAM_BOT_TOKEN);
      } catch {
        return Response.json({ error: "Telegram authentication failed" }, { status: 401, headers: JSON_HEADERS });
      }
      try {
        const result = await accountRequest(env, "/session/create", "POST", { user, startParam: user.startParam || "" });
        if (!result.ok) return Response.json({ error: "Account service temporarily unavailable" }, { status: 502, headers: JSON_HEADERS });
        return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "Account service unavailable" }, { status: 503, headers: JSON_HEADERS });
      }
    }
    if (url.pathname === "/api/profile/promo/redeem" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 1024);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value) || typeof parsed.value.code !== "string") {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid promo code request" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const result = await accountRequest(env, "/profile/promo/redeem", "POST", { code: parsed.value.code }, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/profile/promotion" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 1024);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const result = await accountRequest(env, "/profile/promotion", "POST", parsed.value, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/meteors") {
      if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers: JSON_HEADERS });
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const result = await accountRequest(env, "/meteors", "GET", undefined, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/meteors/subscriptions/buy" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 1024);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const result = await accountRequest(env, "/meteors/subscriptions/buy", "POST", parsed.value, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/meteors/subscriptions/claim" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 1024);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const result = await accountRequest(env, "/meteors/subscriptions/claim", "POST", parsed.value, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/meteors/orders" && request.method === "POST") {
      if (!meteorPaymentsEnabled(env)) {
        return Response.json({ error: "Пополнение временно недоступно", code: "payments_disabled" }, { status: 503, headers: JSON_HEADERS });
      }
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      if (!token || token.length > 256) return Response.json({ error: "Unauthorized" }, { status: 401, headers: JSON_HEADERS });
      const parsed = await readJsonBody(request, 2048);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const body = parsed.value;
      const pack = findMeteorPack(body?.packId);
      if (!pack) return Response.json({ error: "Unknown Meteor pack" }, { status: 400, headers: JSON_HEADERS });
      const result = await accountRequest(env, "/meteors/order", "POST", { packId: pack.id }, token);
      if (!result.ok) return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
      const created = await result.json().catch(() => null);
      if (!created?.ok || !created.order) {
        return Response.json({ error: "Не удалось создать заказ" }, { status: 502, headers: JSON_HEADERS });
      }
      try {
        const invoiceLink = await createMeteorInvoiceLink(env.TELEGRAM_BOT_TOKEN, created.order);
        return Response.json({
          ok: true,
          orderId: created.order.orderId,
          packId: created.order.packId,
          starsAmount: created.order.starsAmount,
          meteors: created.order.meteors,
          invoiceLink,
        }, { headers: JSON_HEADERS });
      } catch (error) {
        return Response.json({
          error: "Не удалось создать счёт Telegram",
          code: "invoice_failed",
          retryable: error?.transient === true,
        }, { status: 502, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/telegram/webhook" && request.method === "POST") {
      if (!env.TELEGRAM_WEBHOOK_SECRET) {
        return Response.json({ error: "Webhook is not configured" }, { status: 503, headers: JSON_HEADERS });
      }
      if (!verifyTelegramWebhookSecret(request, env.TELEGRAM_WEBHOOK_SECRET)) {
        return Response.json({ error: "Unauthorized" }, { status: 401, headers: JSON_HEADERS });
      }
      if (!env.TELEGRAM_BOT_TOKEN) {
        return Response.json({ error: "Bot token is not configured" }, { status: 503, headers: JSON_HEADERS });
      }
      // Settlement must keep working even when the owner has just switched new
      // purchases off: an invoice created a minute earlier can still be paid.
      const parsed = await readJsonBody(request, 64 * 1024);
      const update = parsed.ok ? parsed.value : null;
      if (!update || typeof update !== "object" || Array.isArray(update)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid update" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const query = update.pre_checkout_query;
      if (query && typeof query === "object") {
        const lookup = await accountRequest(env, "/meteors/order/by-payload", "POST", { payload: query.invoice_payload });
        if (!lookup.ok && lookup.status !== 404) {
          // Transient lookup failure: do not reject the payment, let Telegram retry.
          return Response.json({ ok: false, retryable: true }, { status: 502, headers: JSON_HEADERS });
        }
        const found = lookup.ok ? await lookup.json().catch(() => null) : null;
        const order = found?.ok ? found.order : null;
        const validation = validateMeteorStarsPreCheckout(query, order);
        try {
          await answerPreCheckoutQuery(
            env.TELEGRAM_BOT_TOKEN,
            query.id,
            validation.ok,
            "Детали платежа не совпадают с заказом",
          );
        } catch (error) {
          return Response.json({ ok: false, transient: error?.transient === true }, { status: 502, headers: JSON_HEADERS });
        }
        return Response.json({ ok: true, stage: "pre_checkout", accepted: validation.ok }, { headers: JSON_HEADERS });
      }
      const message = update.message;
      if (message && typeof message === "object" && message.successful_payment) {
        let result, settled;
        try {
          result = await accountRequest(env, "/meteors/settle", "POST", {
            payload: message.successful_payment.invoice_payload,
            message,
          });
          settled = result.ok ? await result.json().catch(() => null) : null;
        } catch {
          return Response.json({ ok: false, retryable: true }, { status: 502, headers: JSON_HEADERS });
        }
        if (!result.ok || !settled) {
          // Storage failure: acknowledge nothing, Telegram will redeliver.
          return Response.json({ ok: false, retryable: true }, { status: 502, headers: JSON_HEADERS });
        }
        if (!settled.ok) {
          // Malformed or forged updates are permanent: acknowledge and stop.
          return Response.json({ ok: true, stage: "successful_payment", credited: 0, reason: settled.reason || "rejected" }, { headers: JSON_HEADERS });
        }
        return Response.json({
          ok: true,
          stage: "successful_payment",
          duplicate: settled.duplicate === true,
          credited: Number(settled.credited) || 0,
        }, { headers: JSON_HEADERS });
      }
      if (message && typeof message === "object" && message.refunded_payment) {
        let result, refunded;
        try {
          result = await accountRequest(env, "/meteors/refund", "POST", {
            payload: message.refunded_payment.invoice_payload,
            message,
          });
          refunded = result.ok ? await result.json().catch(() => null) : null;
        } catch {
          return Response.json({ ok: false, retryable: true }, { status: 502, headers: JSON_HEADERS });
        }
        if (!result.ok || !refunded) {
          return Response.json({ ok: false, retryable: true }, { status: 502, headers: JSON_HEADERS });
        }
        return Response.json({
          ok: true,
          stage: "refunded_payment",
          duplicate: refunded.duplicate === true,
          debited: Number(refunded.debited) || 0,
          reason: refunded.ok === false ? refunded.reason || "rejected" : undefined,
        }, { headers: JSON_HEADERS });
      }
      return Response.json({ ok: true, ignored: true }, { headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/me" || url.pathname === "/api/profile") {
      if (!["GET", "PUT"].includes(request.method)) return Response.json({ error: "Method not allowed" }, { status: 405, headers: JSON_HEADERS });
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      if (url.pathname === "/api/profile" && request.method === "PUT") {
        return Response.json(
          { error: "Profile is read-only; client profile writes are disabled", code: "PROFILE_WRITE_DISABLED" },
          { status: 403, headers: JSON_HEADERS },
        );
      }
      const path = url.pathname === "/api/me" ? "/me" : "/profile";
      const result = await accountRequest(env, path, "GET", undefined, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/profile/loadout" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 8192);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const result = await accountRequest(env, "/profile/loadout", "POST", parsed.value, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/progression/battle" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 8192);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const result = await accountRequest(env, "/progression/battle", "POST", parsed.value, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/economy/transactions" && request.method === "GET") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const result = await accountRequest(env, "/economy/transactions", "GET", undefined, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/economy/open-skin-crate" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const result = await accountRequest(env, "/economy/open-skin-crate", "POST", {}, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/economy/profile-frame" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 1024);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const body = parsed.value;
      const result = await accountRequest(env, "/economy/profile-frame", "POST", body, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/economy/equip-skin" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 1024);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const body = parsed.value;
      const result = await accountRequest(env, "/economy/equip-skin", "POST", body, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/economy/open-crate" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 1024);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const body = parsed.value;
      const result = await accountRequest(env, "/economy/open-crate", "POST", body, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/economy/hero-upgrade" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const parsed = await readJsonBody(request, 4096);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
      }
      const body = parsed.value;
      const result = await accountRequest(env, "/economy/hero-upgrade", "POST", body, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/ranked/ticket" && request.method === "POST") {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const result = await accountRequest(env, "/social/ranked/ticket", "POST", {}, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname.startsWith("/api/social")) {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const suffix = url.pathname.slice("/api/social".length).replace(/\/$/, "");
      let body;
      if (request.method !== "GET") {
        const parsed = await readJsonBody(request, 512 * 1024);
        if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
          return Response.json({ error: parsed.reason === "payload_too_large" ? "Payload too large" : "Invalid JSON" }, { status: parsed.ok ? 400 : parsed.status, headers: JSON_HEADERS });
        }
        body = parsed.value;
      }
      const result = await accountRequest(env, "/social" + suffix + (url.search || ""), request.method, body, token);
      return new Response(result.body, { status: result.status, headers: JSON_HEADERS });
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return Response.json({ error: "WebSocket upgrade required" }, { status: 426 });
      }
      const headers = new Headers(request.headers);
      for (const key of ["x-match-invite", "x-match-user", "x-match-peer", "x-match-mode", "x-party-id", "x-party-user", "x-party-size", "x-ranked-user", "x-ticket-mode", "x-ticket-arena"]) headers.delete(key);
      const ticket = url.searchParams.get("ticket") || "";
      if (ticket) {
        if (!/^[A-Za-z0-9_-]{40,80}$/.test(ticket)) return Response.json({ error: "Invalid matchmaking ticket" }, { status: 401 });
        const consumed = await accountRequest(env, "/ticket/consume", "POST", { ticket });
        if (!consumed.ok) return new Response(consumed.body, { status: consumed.status, headers: JSON_HEADERS });
        const access = await consumed.json().catch(() => null);
        if (access?.ok && access.kind === "ranked") {
          if (!/^[0-9]{1,24}$/.test(access.userId || "") || access.mode !== "ranked_duel") return Response.json({ error: "Invalid ranked matchmaking ticket" }, { status: 401, headers: JSON_HEADERS });
          headers.set("x-ranked-user", access.userId);
          headers.set("x-ticket-mode", "ranked_duel");
          headers.set("x-ticket-arena", "ranked");
        } else if (access?.ok && access.kind === "party") {
          if (!/^[0-9a-f-]{36}$/i.test(access.partyId || "") || !/^[0-9]{1,24}$/.test(access.userId || "") || !Number.isInteger(access.partySize) || access.partySize < 1 || access.partySize > 6 || !QUEUE_MODES.has(access.mode) || !ARENA_QUEUE_TYPES.has(access.arenaType)) {
            return Response.json({ error: "Invalid party matchmaking ticket" }, { status: 401, headers: JSON_HEADERS });
          }
          headers.set("x-party-id", access.partyId);
          headers.set("x-party-user", access.userId);
          headers.set("x-party-size", String(access.partySize));
          headers.set("x-ticket-mode", access.mode);
          headers.set("x-ticket-arena", access.arenaType);
        } else {
          if (!access?.ok || !access.inviteId || !access.userId || !access.peerId || access.mode !== "ranked_duel") {
            return Response.json({ error: "Invalid private match ticket" }, { status: 401, headers: JSON_HEADERS });
          }
          headers.set("x-match-invite", access.inviteId);
          headers.set("x-match-user", access.userId);
          headers.set("x-match-peer", access.peerId);
          headers.set("x-match-mode", access.mode);
          headers.set("x-ticket-mode", access.mode);
        }
      }
      const forwarded = new Request(request, { headers });
      for (const key of ["x-match-invite", "x-match-user", "x-match-peer", "x-match-mode", "x-party-id", "x-party-user", "x-party-size", "x-ranked-user", "x-ticket-mode", "x-ticket-arena"]) {
        const value = headers.get(key);
        if (value) forwarded.headers.set(key, value);
        else forwarded.headers.delete(key);
      }
      const id = env.MATCHMAKER.idFromName("global-matchmaking");
      return env.MATCHMAKER.get(id).fetch(forwarded);
    }

    return Response.json(
      { service: "intergalactic-wars-online", endpoints: ["/health", "/ws"] },
      { headers: JSON_HEADERS },
    );
  },
};

export class Matchmaker {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }

    const url = new URL(request.url);
    const playerId = (url.searchParams.get("playerId") || "").slice(0, 80);
    let rating = Number(url.searchParams.get("rating") || 0);
    const mode = request.headers.get("x-ticket-mode") || url.searchParams.get("mode") || "ranked_duel";
    const arenaType = request.headers.get("x-ticket-arena") || url.searchParams.get("arenaType") || (mode === "boss_coop" ? "survival" : mode === "battle_royale" ? "royale" : "ranked");
    const inviteId = request.headers.get("x-match-invite") || "";
    const userId = request.headers.get("x-match-user") || "";
    const peerUserId = request.headers.get("x-match-peer") || "";
    const partyId = request.headers.get("x-party-id") || "";
    const partyUserId = request.headers.get("x-party-user") || "";
    const partySize = Number(request.headers.get("x-party-size") || 0);
    const privateMode = !!inviteId;
    const partyMode = !!partyId;
    const rankedUserId = request.headers.get("x-ranked-user") || (partyMode && arenaType === "ranked" && partySize === 1 ? partyUserId : "");
    const rankedMode = !!rankedUserId;
    const teamSize = privateMode ? 2 : (mode === "boss_coop" ? 3 : mode === "battle_royale" ? 6 : 2);
    let roster = [];
    let heroLevels = {};

    try {
      const parsedLv = JSON.parse(url.searchParams.get("levels") || "{}");
      if (parsedLv && typeof parsedLv === "object" && !Array.isArray(parsedLv)) {
        for (const [k, v] of Object.entries(parsedLv)) {
          if (/^[a-zA-Z0-9_-]{1,48}$/.test(k)) {
            heroLevels[k] = Math.max(1, Math.min(150, Math.floor(Number(v) || 1)));
          }
        }
      }
    } catch {}

    try {
      const parsed = JSON.parse(url.searchParams.get("roster") || "[]");
      if (Array.isArray(parsed)) {
        roster = [...new Set(
          parsed.filter((id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(id)),
        )].slice(0, 3);
      }
    } catch {}

    const expectedRosterSize = ["survival", "raid", "royale"].includes(arenaType) ? 1 : 3;
    const validQueue =
      (["ranked", "team", "tournament", "friend"].includes(arenaType) && mode === "ranked_duel") ||
      (["survival", "raid"].includes(arenaType) && mode === "boss_coop") ||
      (arenaType === "royale" && mode === "battle_royale");
    if (
      !/^[a-zA-Z0-9_-]{8,80}$/.test(playerId) ||
      !Number.isFinite(rating) ||
      rating < 0 ||
      rating > 100000 ||
      !QUEUE_MODES.has(mode) ||
      !ARENA_QUEUE_TYPES.has(arenaType) ||
      !validQueue ||
      roster.length !== expectedRosterSize ||
      (privateMode && (partyMode || rankedMode || mode !== "ranked_duel" || !/^[0-9]{1,24}$/.test(userId) || !/^[0-9]{1,24}$/.test(peerUserId) || userId === peerUserId || !/^[0-9a-f-]{36}$/i.test(inviteId))) ||
      (rankedMode && (privateMode || (partyMode && !(arenaType === "ranked" && partySize === 1 && partyUserId === rankedUserId)) || mode !== "ranked_duel" || arenaType !== "ranked" || !/^[0-9]{1,24}$/.test(rankedUserId))) ||
      (!rankedMode && arenaType === "ranked") ||
      (partyMode && (privateMode || (rankedMode && !(arenaType === "ranked" && partySize === 1 && partyUserId === rankedUserId)) || (arenaType==="ranked" && partySize>1) || !/^[0-9a-f-]{36}$/i.test(partyId) || !/^[0-9]{1,24}$/.test(partyUserId) || !Number.isInteger(partySize) || partySize < 1 || partySize > teamSize))
    ) {
      return Response.json({ error: "Invalid playerId, rating, mode or roster" }, { status: 400 });
    }

    // Ranked matchmaking uses the account ledger, never a rating supplied in
    // the WebSocket URL by the game client.
    if (rankedMode) {
      const store = this.env?.ACCOUNT_STORE;
      if (!store) return Response.json({ error: "Ranked account store unavailable" }, { status: 503 });
      const identityResponse = await store.get(store.idFromName("global-account-store")).fetch("https://account.internal/ranked/identities", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userIds: [rankedUserId] }),
      });
      if (!identityResponse.ok) return Response.json({ error: "Could not load authoritative rating" }, { status: 503 });
      const identityBody = await identityResponse.json().catch(() => ({}));
      const identity = (identityBody.identities || []).find(x => String(x.userId) === String(rankedUserId));
      if (!identity || !Number.isFinite(Number(identity.rating))) return Response.json({ error: "Authoritative rating unavailable" }, { status: 503 });
      rating = Math.max(0, Math.min(100000, Math.round(Number(identity.rating))));
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      playerId,
      rating: Math.round(rating),
      roster,
      heroLevels,
      mode,
      teamSize,
      status: "waiting",
      inviteId: privateMode ? inviteId : null,
      userId: privateMode ? userId : (partyMode ? partyUserId : (rankedMode ? rankedUserId : null)),
      rankedUserId: rankedMode ? rankedUserId : null,
      peerUserId: privateMode ? peerUserId : null,
      partyId: partyMode ? partyId : null,
      partySize: partyMode ? partySize : 0,
      arenaType,
      teamIndex: null,
      connectedAt: Date.now(),
    });

    const eligibleWaiting = this.ctx.getWebSockets()
      .filter((socket) => {
        const data = socket.deserializeAttachment() || {};
        return socket !== server &&
          data.status === "waiting" &&
          data.mode === mode &&
          data.arenaType === arenaType &&
          data.teamSize === teamSize &&
          data.playerId !== playerId &&
          socket.readyState === WebSocket.READY_STATE_OPEN &&
          (privateMode
            ? data.inviteId === inviteId && data.userId === peerUserId && data.peerUserId === userId
            : !data.inviteId && (rankedMode ? (data.rankedUserId && data.rankedUserId !== rankedUserId) : !data.rankedUserId));
      });

    // Ranked matchmaking prefers a close MMR opponent, but never leaves a player
    // waiting solely because the queue currently has no one inside the rating window.
    const waiting = rankedMode
      ? (() => {
          const closeMatches = eligibleWaiting.filter((socket) => {
            const data = socket.deserializeAttachment() || {};
            return Math.abs(data.rating - Math.round(rating)) <=
              Math.max(ratingWindow(data.rating), ratingWindow(rating));
          });
          const pool = closeMatches.length ? closeMatches : eligibleWaiting;
          return pool.sort((a, b) => {
            const aa = a.deserializeAttachment() || {};
            const bb = b.deserializeAttachment() || {};
            const ratingDifference = Math.abs(aa.rating - Math.round(rating)) - Math.abs(bb.rating - Math.round(rating));
            return ratingDifference || (aa.connectedAt || 0) - (bb.connectedAt || 0);
          });
        })()
      : eligibleWaiting.sort((a, b) => {
          const aa = a.deserializeAttachment() || {};
          const bb = b.deserializeAttachment() || {};
          return (aa.connectedAt || 0) - (bb.connectedAt || 0);
        });

    let participants = [];
    if (partyMode && partySize > 1) {
      const sameParty = waiting.filter((s) => {
        const d = s.deserializeAttachment() || {};
        return d.partyId === partyId && d.userId !== partyUserId;
      });
      if (1 + sameParty.length >= partySize) {
        const partyBlock = [server, ...sameParty.slice(0, partySize - 1)];
        if (partyBlock.length === teamSize) {
          participants = partyBlock;
        } else {
          const solos = waiting.filter((s) => {
            const d = s.deserializeAttachment() || {};
            return !d.partyId || Number(d.partySize) <= 1;
          });
          if (partyBlock.length + solos.length >= teamSize) {
            participants = [...partyBlock, ...solos.slice(0, teamSize - partyBlock.length)];
          }
        }
      }
    } else {
      const partyGroups = new Map();
      const solos = [];
      for (const s of waiting) {
        const d = s.deserializeAttachment() || {};
        if (d.partyId && Number(d.partySize) > 1) {
          const g = partyGroups.get(d.partyId) || { size: Number(d.partySize), list: [] };
          g.list.push(s);
          partyGroups.set(d.partyId, g);
        } else {
          solos.push(s);
        }
      }
      const picked = [server];
      for (const g of partyGroups.values()) {
        if (g.list.length >= g.size && picked.length + g.size <= teamSize) {
          picked.push(...g.list.slice(0, g.size));
        }
      }
      while (picked.length < teamSize && solos.length) picked.push(solos.shift());
      if (picked.length === teamSize) participants = picked;
    }
    if (participants.length === teamSize) {
      const roomId = crypto.randomUUID();
      if (rankedMode) {
        participants.forEach((socket) => {
          const d0 = socket.deserializeAttachment() || {};
          socket.serializeAttachment({ ...d0, status: "registering", roomId });
        });
      }
      let players = participants.map((socket) => {
        const data = socket.deserializeAttachment() || {};
        return {
          playerId: data.playerId,
          rating: data.rating,
          roster: data.roster,
          heroLevels: data.heroLevels || {},
          accountId: data.rankedUserId || null,
        };
      });
      if (rankedMode) {
        const store = this.env?.ACCOUNT_STORE;
        if (store) {
          const identityResponse = await store.get(store.idFromName("global-account-store")).fetch("https://account.internal/ranked/identities", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ userIds: players.map(p => p.accountId).filter(Boolean) })
          });
          if (identityResponse.ok) {
            const identityBody = await identityResponse.json().catch(() => ({}));
            const byUserId = new Map((identityBody.identities || []).map(x => [String(x.userId), x]));
            players = players.map(p => {
              const identity = byUserId.get(String(p.accountId)) || {};
              return { ...p, username: identity.username || "", firstName: identity.firstName || "", lastName: identity.lastName || "", heroLevels: (identity.heroLevels && Object.keys(identity.heroLevels).length) ? identity.heroLevels : (p.heroLevels || {}) };
            });
          }
        }
      }
      if (rankedMode) {
        participants.forEach((socket,index)=>{
          const data=socket.deserializeAttachment()||{};
          socket.serializeAttachment({...data,status:"registering",roomId,teamIndex:index,participantIds:players.map(player=>player.playerId)});
        });
        const store = this.env?.ACCOUNT_STORE;
        const register = store ? await store.get(store.idFromName("global-account-store")).fetch("https://account.internal/ranked/register", {
          method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({matchId:roomId,players:players.map(p=>p.accountId)})
        }) : null;
        if (!register?.ok) {
          for (const peer of participants) { try { peer.send(JSON.stringify({type:"match-error",message:"Не удалось зарегистрировать рейтинговый матч"})); peer.close(1011,"Ranked registration failed"); } catch {} }
          return new Response(null,{status:101,webSocket:client});
        }
      }

      const startAt = Date.now() + 10000;
      participants.forEach((socket, index) => {
        const data = socket.deserializeAttachment() || {};
        socket.serializeAttachment({
          ...data,
          status: "matched",
          roomId,
          teamIndex: index,
          participantIds: players.map((player) => player.playerId),
        });

        if (mode === "ranked_duel") {
          const opponent = players[index === 0 ? 1 : 0];
          socket.send(JSON.stringify({
            type: "matched",
            mode,
            roomId,
            startAt,
            self: { playerId: data.playerId, rating: data.rating, accountId: data.rankedUserId || null },
            teamIndex: index,
            opponent,
          }));
        } else {
          socket.send(JSON.stringify({
            type: "matched",
            mode,
            roomId,
            startAt,
            selfPlayerId: data.playerId,
            teamIndex: index,
            team: players,
          }));
        }
      });
    } else {
      server.send(JSON.stringify({
        type: "waiting",
        mode,
        rating: Math.round(rating),
        playersFound: 1,
        playersNeeded: teamSize,
      }));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    const data = socket.deserializeAttachment() || {};
    if (data.status !== "matched" || !data.roomId) return;

    let packet;
    try {
      if (typeof message !== "string" || message.length > 16_384) return;
      packet = JSON.parse(message);
    } catch {
      return;
    }

    if (packet?.type === "ranked-result") {
      // A client-reported winner is not proof of a match outcome. Until combat
      // simulation and result validation run server-side, ranked settlement is
      // deliberately disabled rather than allowing clients to mint MMR.
      try {
        socket.send(JSON.stringify({
          type: "ranked-result-error",
          code: "SERVER_RESULT_VALIDATION_REQUIRED",
          message: "Рейтинговый результат пока не принимается: требуется серверная проверка боя.",
        }));
      } catch {}
      return;
    }
    const allowed = new Set(["input", "action", "snapshot", "hit", "leave", "ping"]);
    if (!packet || !allowed.has(packet.type)) return;
    for (const peer of this.ctx.getWebSockets()) {
      if (peer === socket || peer.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const peerData = peer.deserializeAttachment() || {};
      if (peerData.status === "matched" && peerData.roomId === data.roomId) {
        try { peer.send(JSON.stringify({
          type: "peer-event",
          roomId: data.roomId,
          playerId: data.playerId,
          teamIndex: data.teamIndex,
          event: packet,
        })); } catch {}
      }
    }
  }

  webSocketClose(socket, code, reason) {
    this.notifyPeers(socket, "opponent-disconnected");
    try { socket.close(code, reason); } catch {}
  }

  webSocketError(socket) {
    this.notifyPeers(socket, "opponent-disconnected");
  }

  notifyPeers(socket, type) {
    const data = socket.deserializeAttachment() || {};
    if (!data.roomId) return;
    for (const peer of this.ctx.getWebSockets()) {
      if (peer === socket || peer.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const peerData = peer.deserializeAttachment() || {};
      if (peerData.roomId === data.roomId) {
        try { peer.send(JSON.stringify({
          type,
          roomId: data.roomId,
          playerId: data.playerId,
          teamIndex: data.teamIndex,
        })); } catch {}
      }
    }
  }
}


const SERVER_HERO_RARITY = Object.freeze({
  "kael": 1,
  "vega": 1,
  "dorn": 1,
  "echo": 1,
  "lyra": 2,
  "borr": 2,
  "mira": 2,
  "nyx": 3,
  "sol": 3,
  "atlas": 3,
  "spider": 4,
  "sonic": 4,
  "katniss": 4,
  "shrek": 4,
  "saitama": 5,
  "vader": 5,
  "kratos": 5,
  "kirby": 5,
  "pravosudie": 6,
  "luigi": 1,
  "bart": 1,
  "homer": 1,
  "sponge": 1,
  "tails": 1,
  "megaman": 1,
  "deku": 1,
  "luffy": 1,
  "widow": 1,
  "joker": 2,
  "rem": 2,
  "dk": 2,
  "scorpion": 2,
  "aquaman": 2,
  "wolverine": 2,
  "deadpool": 2,
  "sasuke": 2,
  "strange": 2,
  "flash": 3,
  "zoro": 3,
  "ichigo": 3,
  "chief": 3,
  "panther": 3,
  "cap": 3,
  "bowser": 3,
  "hulk": 4,
  "ironman": 4,
  "batman": 4,
  "wonder": 4,
  "vegeta": 4,
  "superman": 5,
  "gojo": 5,
  "thanos": 5,
  "ganon": 5,
  "sephiroth": 5,
  "yoda": 5,
  "allmight": 5,
  "wanda": 5,
  "frieza": 5,
  "sukuna": 5,
  "gandalf": 5,
  "zelda": 5,
  "mewtwo": 5,
  "venom": 4,
  "reinhardt": 4,
  "groot": 4,
  "juggernaut": 4,
  "geralt": 4,
  "ezio": 4,
  "mikasa": 4,
  "ryu": 4,
  "lara": 4,
  "storm": 4,
  "itachi": 4,
  "samus": 4,
  "mercy": 4,
  "obiwan": 4,
  "aang": 4,
  "profx": 4,
  "moana": 4,
  "hellboy": 3,
  "thing": 3,
  "ralph": 3,
  "totoro": 3,
  "bane": 3,
  "cloud": 3,
  "jon": 3,
  "sparrow": 3,
  "indy": 3,
  "inosuke": 3,
  "killua": 3,
  "subzero": 3,
  "neo": 3,
  "harry": 3,
  "megumin": 3,
  "natsu": 3,
  "todoroki": 3,
  "hawkeye": 3,
  "legolas": 3,
  "cyborg": 3,
  "raiden": 3,
  "lantern": 3,
  "starlord": 3,
  "baymax": 3,
  "peach": 3,
  "rapunzel": 3,
  "sailormoon": 3,
  "sakura": 3,
  "orihime": 3,
  "mei": 3,
  "tink": 3,
  "chopper": 3,
  "patrick": 2,
  "raph": 2,
  "obelix": 2,
  "gimli": 2,
  "zangief": 2,
  "franky": 2,
  "sully": 2,
  "bigdaddy": 2,
  "hagrid": 2,
  "leo": 2,
  "ken": 2,
  "chunli": 2,
  "kirito": 2,
  "inuyasha": 2,
  "gon": 2,
  "jotaro": 2,
  "dante": 2,
  "kakashi": 2,
  "harley": 2,
  "robin": 2,
  "mulan": 2,
  "cmarvel": 2,
  "cyclops": 2,
  "gambit": 2,
  "ahri": 2,
  "ace": 2,
  "edward": 2,
  "jinx": 2,
  "rocket": 2,
  "boba": 2,
  "starfire": 2,
  "loki": 2,
  "donnie": 2,
  "hermione": 2,
  "bulma": 2,
  "nami": 2,
  "lucy": 2,
  "marge": 2,
  "leia": 2,
  "rosalina": 2,
  "squidward": 2,
  "poppins": 2,
  "ash": 2,
  "peter": 1,
  "fred": 1,
  "wario": 1,
  "dedede": 1,
  "cartman": 1,
  "garfield": 1,
  "po": 1,
  "incredible": 1,
  "chewie": 1,
  "crewmate": 1,
  "honda": 1,
  "doomguy": 1,
  "steve": 1,
  "mikey": 1,
  "finn": 1,
  "aladdin": 1,
  "popeye": 1,
  "crash": 1,
  "minion": 1,
  "shaggy": 1,
  "tom": 1,
  "johnny": 1,
  "trooper": 1,
  "rick": 1,
  "bugs": 1,
  "buzz": 1,
  "toad": 1,
  "light": 1,
  "yugi": 1,
  "dexter": 1,
  "ben10": 1,
  "raven": 1,
  "pyro": 1,
  "tracer": 1,
  "pit": 1,
  "inkling": 1,
  "gru": 1,
  "woody": 1,
  "anna": 1,
  "daisy": 1,
  "dora": 1,
  "velma": 1,
  "sandy": 1,
  "snowwhite": 1,
  "joy": 1,
  "lisa": 1,
  "bubblegum": 1
});
const SERVER_UPGRADE_CAPS = Object.freeze([0, 10, 18, 26, 34, 42, 50]);
const SERVER_SKIN_CATALOG = Object.freeze({"kael_s1":{"charId":"kael","rar":1},"kael_s2":{"charId":"kael","rar":2},"kael_s3":{"charId":"kael","rar":3},"vega_s1":{"charId":"vega","rar":1},"vega_s2":{"charId":"vega","rar":2},"vega_s3":{"charId":"vega","rar":3},"dorn_s1":{"charId":"dorn","rar":1},"dorn_s2":{"charId":"dorn","rar":2},"dorn_s3":{"charId":"dorn","rar":3},"echo_s1":{"charId":"echo","rar":1},"echo_s2":{"charId":"echo","rar":2},"echo_s3":{"charId":"echo","rar":3},"lyra_s1":{"charId":"lyra","rar":1},"lyra_s2":{"charId":"lyra","rar":2},"lyra_s3":{"charId":"lyra","rar":3},"borr_s1":{"charId":"borr","rar":1},"borr_s2":{"charId":"borr","rar":2},"borr_s3":{"charId":"borr","rar":3},"mira_s1":{"charId":"mira","rar":1},"mira_s2":{"charId":"mira","rar":2},"mira_s3":{"charId":"mira","rar":3},"nyx_s1":{"charId":"nyx","rar":1},"nyx_s2":{"charId":"nyx","rar":2},"nyx_s3":{"charId":"nyx","rar":3},"sol_s1":{"charId":"sol","rar":1},"sol_s2":{"charId":"sol","rar":2},"sol_s3":{"charId":"sol","rar":3},"atlas_s1":{"charId":"atlas","rar":1},"atlas_s2":{"charId":"atlas","rar":2},"atlas_s3":{"charId":"atlas","rar":3},"spider_s1":{"charId":"spider","rar":1},"spider_s2":{"charId":"spider","rar":2},"spider_s3":{"charId":"spider","rar":3},"sonic_s1":{"charId":"sonic","rar":1},"sonic_s2":{"charId":"sonic","rar":2},"sonic_s3":{"charId":"sonic","rar":3},"katniss_s1":{"charId":"katniss","rar":1},"katniss_s2":{"charId":"katniss","rar":2},"katniss_s3":{"charId":"katniss","rar":3},"shrek_s1":{"charId":"shrek","rar":1},"shrek_s2":{"charId":"shrek","rar":2},"shrek_s3":{"charId":"shrek","rar":3},"saitama_s1":{"charId":"saitama","rar":1},"saitama_s2":{"charId":"saitama","rar":2},"saitama_s3":{"charId":"saitama","rar":3},"vader_s1":{"charId":"vader","rar":1},"vader_s2":{"charId":"vader","rar":2},"vader_s3":{"charId":"vader","rar":3},"kratos_s1":{"charId":"kratos","rar":1},"kratos_s2":{"charId":"kratos","rar":2},"kratos_s3":{"charId":"kratos","rar":3},"kirby_s1":{"charId":"kirby","rar":1},"kirby_s2":{"charId":"kirby","rar":2},"kirby_s3":{"charId":"kirby","rar":3}});
const SERVER_PROFILE_FRAMES = Object.freeze({ violet: false, amethyst: false, inferno: false, champion: false, veteran: false, collector: false, master: false, conqueror: false, eternal: false, crystal: true });

export class AccountStore {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // The Telegram Stars test harness is never initialized in production.
    if (env?.METEOR_TEST_HARNESS === "true") initializeMeteorStarsTestLedger(this.ctx.storage);
    initializeMeteorOrders(this.ctx.storage);
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS users (telegram_id TEXT PRIMARY KEY, username TEXT NOT NULL DEFAULT '', first_name TEXT NOT NULL DEFAULT '', last_name TEXT NOT NULL DEFAULT '', photo_url TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS account_promotions (telegram_id TEXT PRIMARY KEY, granted_at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS promo_redemptions (id TEXT PRIMARY KEY, code TEXT NOT NULL, telegram_id TEXT NOT NULL, redeemed_at INTEGER NOT NULL, rewards_json TEXT NOT NULL DEFAULT '{}', UNIQUE(code,telegram_id));" +
      "CREATE INDEX IF NOT EXISTS promo_redemptions_code_idx ON promo_redemptions(code,redeemed_at);" +
      "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, expires_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);" +
      "CREATE TABLE IF NOT EXISTS profiles (telegram_id TEXT PRIMARY KEY, data_json TEXT NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS economy_transactions (id TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, kind TEXT NOT NULL, currency TEXT NOT NULL, amount INTEGER NOT NULL, balance_after INTEGER NOT NULL, created_at INTEGER NOT NULL, details_json TEXT NOT NULL DEFAULT '{}');" +
      "CREATE INDEX IF NOT EXISTS economy_transactions_user_created_idx ON economy_transactions(telegram_id,created_at DESC);" +
      "CREATE TABLE IF NOT EXISTS meteor_wallets (telegram_id TEXT PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0 CHECK(balance >= 0), updated_at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS meteor_transactions (id TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL, balance_after INTEGER NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '', provider_charge_id TEXT, created_at INTEGER NOT NULL, details_json TEXT NOT NULL DEFAULT '{}', UNIQUE(provider,provider_charge_id));" +
      "CREATE INDEX IF NOT EXISTS meteor_transactions_user_created_idx ON meteor_transactions(telegram_id,created_at DESC);" +
      "CREATE TABLE IF NOT EXISTS ranked_match_tickets (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER NOT NULL DEFAULT 0);" +
      "CREATE TABLE IF NOT EXISTS ranked_matches (match_id TEXT PRIMARY KEY, player_a TEXT NOT NULL, player_b TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, settled_at INTEGER NOT NULL DEFAULT 0);" +
      "CREATE TABLE IF NOT EXISTS ranked_match_reports (match_id TEXT NOT NULL, user_id TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(match_id,user_id));" +
      "CREATE TABLE IF NOT EXISTS ranked_ratings (user_id TEXT PRIMARY KEY, rating INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0, matches INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS ranked_history (match_id TEXT NOT NULL, user_id TEXT NOT NULL, opponent_id TEXT NOT NULL, result TEXT NOT NULL, delta INTEGER NOT NULL, rating_after INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(match_id,user_id));" +
      "CREATE TABLE IF NOT EXISTS season_ratings (season_id TEXT NOT NULL, user_id TEXT NOT NULL, rating INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, matches INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY(season_id,user_id));" +
      "CREATE TABLE IF NOT EXISTS season_rewards (season_id TEXT NOT NULL, user_id TEXT NOT NULL, place INTEGER NOT NULL, coins INTEGER NOT NULL, crystals INTEGER NOT NULL, granted_at INTEGER NOT NULL, PRIMARY KEY(season_id,user_id));" +
      "CREATE INDEX IF NOT EXISTS ranked_ticket_expiry_idx ON ranked_match_tickets(expires_at);" +
      "CREATE TABLE IF NOT EXISTS friend_requests (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(from_id,to_id));" +
      "CREATE INDEX IF NOT EXISTS friend_to_status_idx ON friend_requests(to_id,status);" +
      "CREATE TABLE IF NOT EXISTS battle_invites (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'ranked_duel', status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS battle_invites_to_status_idx ON battle_invites(to_id,status,created_at);" +
      "CREATE TABLE IF NOT EXISTS match_tickets (token_hash TEXT PRIMARY KEY, invite_id TEXT NOT NULL, user_id TEXT NOT NULL, peer_id TEXT NOT NULL, mode TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER NOT NULL DEFAULT 0);" +
      "CREATE UNIQUE INDEX IF NOT EXISTS match_ticket_user_idx ON match_tickets(invite_id,user_id);" +
      "CREATE TABLE IF NOT EXISTS clans (id TEXT PRIMARY KEY, name TEXT NOT NULL, tag TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, created_at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS clan_join_requests (id TEXT PRIMARY KEY, clan_id TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, UNIQUE(clan_id,user_id));" +
      "CREATE TABLE IF NOT EXISTS clan_members (clan_id TEXT NOT NULL, telegram_id TEXT NOT NULL UNIQUE, role TEXT NOT NULL DEFAULT 'member', joined_at INTEGER NOT NULL, PRIMARY KEY(clan_id,telegram_id));" +
      "CREATE TABLE IF NOT EXISTS clan_invites (id TEXT PRIMARY KEY, clan_id TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, UNIQUE(clan_id,to_id));" +
      "CREATE TABLE IF NOT EXISTS party_rooms (id TEXT PRIMARY KEY, leader_id TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'private', status TEXT NOT NULL DEFAULT 'open', mode TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS party_members (room_id TEXT NOT NULL, telegram_id TEXT NOT NULL UNIQUE, ready INTEGER NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL, PRIMARY KEY(room_id,telegram_id));" +
      "CREATE INDEX IF NOT EXISTS party_members_room_idx ON party_members(room_id,joined_at);" +
      "CREATE TABLE IF NOT EXISTS party_invites (id TEXT PRIMARY KEY, room_id TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS party_invites_to_status_idx ON party_invites(to_id,status,created_at);" +
      "CREATE TABLE IF NOT EXISTS party_match_tickets (token_hash TEXT PRIMARY KEY, ticket TEXT NOT NULL, room_id TEXT NOT NULL, user_id TEXT NOT NULL, mode TEXT NOT NULL, party_size INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER NOT NULL DEFAULT 0, UNIQUE(room_id,user_id));"
    );
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO app_meta (key,value) VALUES (?,?)", "existing_player_gift_cutoff", String(Date.now()));
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO app_meta (key,value) VALUES (?,?)", "season_start_month", new Date().toISOString().slice(0,7));
    try { this.ctx.storage.sql.exec("ALTER TABLE ranked_match_reports ADD COLUMN main_character_id TEXT NOT NULL DEFAULT ''"); } catch {}
    try { this.ctx.storage.sql.exec("ALTER TABLE users ADD COLUMN presence_at INTEGER NOT NULL DEFAULT 0"); } catch {}
    for (const sql of ["ALTER TABLE clans ADD COLUMN description TEXT NOT NULL DEFAULT ''","ALTER TABLE clans ADD COLUMN avatar_url TEXT NOT NULL DEFAULT ''","ALTER TABLE clans ADD COLUMN visibility TEXT NOT NULL DEFAULT 'open'","ALTER TABLE clans ADD COLUMN rating INTEGER NOT NULL DEFAULT 0","ALTER TABLE clans ADD COLUMN custom_roles TEXT NOT NULL DEFAULT '[]'"]) { try { this.ctx.storage.sql.exec(sql); } catch {} }
    initializeMeteorPerksStorage(this.ctx.storage);
    // One-time owner-requested write-off of all Meteor balances. It runs once
    // per account store, records the previous balance in the ledger, and never
    // touches purchases made after the marker timestamp.
    try {
      const writeoff = writeOffAllMeteorBalances(this.ctx.storage);
      if (!writeoff.alreadyDone) console.log("Meteor balance write-off:", JSON.stringify(writeoff));
    } catch (error) {
      console.error("Meteor balance write-off failed:", String(error?.message || error));
    }
  }
  recordEconomyTransaction(userId, kind, currency, amount, balanceAfter, details = {}, now = Date.now()) {
    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      "INSERT INTO economy_transactions (id,telegram_id,kind,currency,amount,balance_after,created_at,details_json) VALUES (?,?,?,?,?,?,?,?)",
      id, String(userId), String(kind), String(currency), Math.trunc(Number(amount) || 0),
      Math.trunc(Number(balanceAfter) || 0), Number(now), JSON.stringify(details || {})
    );
    return id;
  }
  grantSeasonReward(userId, now) {
    return this.ctx.storage.transactionSync(() => {
      const date=new Date(now);date.setUTCDate(1);date.setUTCMonth(date.getUTCMonth()-1);
      const seasonId=date.toISOString().slice(0,7);
      const top=this.ctx.storage.sql.exec("SELECT user_id,rating,wins,matches FROM season_ratings WHERE season_id=? ORDER BY rating DESC,wins DESC,matches ASC,user_id ASC LIMIT 3",seasonId).toArray();
      const index=top.findIndex(x=>String(x.user_id)===String(userId));
      if(index<0)return null;
      const existing=this.ctx.storage.sql.exec("SELECT place,coins,crystals FROM season_rewards WHERE season_id=? AND user_id=?",seasonId,userId).toArray()[0];
      if(existing)return null;
      const rewards=[{coins:10000,crystals:1000},{coins:7000,crystals:700},{coins:5000,crystals:500}];
      const reward=rewards[index];
      const row=this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?",userId).toArray()[0];
      let profile={};try{profile=JSON.parse(row?.data_json||"{}");}catch{}
      if(!profile||typeof profile!=="object"||Array.isArray(profile)) profile={};
      profile.coins=Math.max(0,Number(profile.coins)||0)+reward.coins;
      profile.crystals=Math.max(0,Number(profile.crystals)||0)+reward.crystals;
      this.recordEconomyTransaction(userId,"season_reward","coins",reward.coins,profile.coins,{seasonId,place:index+1},now);
      this.recordEconomyTransaction(userId,"season_reward","crystals",reward.crystals,profile.crystals,{seasonId,place:index+1},now);
      profile.seasonRewards=Array.isArray(profile.seasonRewards)?profile.seasonRewards:[];
      profile.seasonRewards.unshift({seasonId,place:index+1,coins:reward.coins,crystals:reward.crystals,grantedAt:now});
      profile.seasonRewards=profile.seasonRewards.slice(0,12);
      this.ctx.storage.sql.exec("INSERT INTO season_rewards (season_id,user_id,place,coins,crystals,granted_at) VALUES (?,?,?,?,?,?)",seasonId,userId,index+1,reward.coins,reward.crystals,now);
      this.ctx.storage.sql.exec("INSERT INTO profiles (telegram_id,data_json,updated_at) VALUES (?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET data_json=excluded.data_json,updated_at=excluded.updated_at",userId,JSON.stringify(profile),now);
      return {seasonId,place:index+1,...reward};
    });
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/_internal/health" && request.method === "GET") {
      const writeoff = meteorBalanceWriteoffStatus(this.ctx.storage);
      return Response.json({
        ok: true,
        class: "AccountStore",
        sessionCreateRoute: true,
        maintenance: {
          meteorBalanceWriteoffAt: writeoff.completedAt,
          meteorWallets: writeoff.wallets,
          meteorWalletsWithBalance: writeoff.walletsWithBalance,
          meteorBalanceTotal: writeoff.balanceTotal,
          meteorWriteoffEntries: writeoff.writeoffEntries,
        },
      });
    }
    // Internal order endpoints. They are reachable only through the Worker's
    // Durable Object binding, never from the public internet.
    if (url.pathname === "/meteors/order/by-payload" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const order = findMeteorOrderByPayload(this.ctx.storage, body?.payload);
      return order ? Response.json({ ok: true, order }) : Response.json({ error: "Order not found" }, { status: 404 });
    }
    if (url.pathname === "/meteors/settle" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const result = settleMeteorPayment(this.ctx.storage, {
        payload: body?.payload,
        message: body?.message,
        now: Date.now(),
      });
      return Response.json(result);
    }
    if (url.pathname === "/meteors/refund" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const result = refundMeteorPayment(this.ctx.storage, {
        payload: body?.payload,
        message: body?.message,
        now: Date.now(),
      });
      return Response.json(result);
    }
    if (url.pathname === "/ranked/identities" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const ids = Array.isArray(body.userIds) ? [...new Set(body.userIds.map(x => String(x || "")).filter(x => /^[0-9]{1,24}$/.test(x)))].slice(0, 8) : [];
      if (!ids.length) return Response.json({ identities: [] });
      const identities = ids.map(userId => {
        const row = this.ctx.storage.sql.exec("SELECT username,first_name,last_name FROM users WHERE telegram_id=?", userId).toArray()[0] || {};
        const ledger = this.ctx.storage.sql.exec("SELECT rating FROM ranked_ratings WHERE user_id=?", userId).toArray()[0];
        const profRow = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", userId).toArray()[0];
        const heroLevels = {};
        if (profRow?.data_json) {
          try {
            const hp = JSON.parse(profRow.data_json)?.heroProgress;
            if (hp && typeof hp === "object") {
              for (const [hid, entry] of Object.entries(hp)) {
                let xp = Math.max(0, Number(entry?.xp) || 0), lv = 1, need = 100;
                while (lv < 150 && xp >= need) { xp -= need; lv++; need = 100 + lv * 45; }
                heroLevels[hid] = lv;
              }
            }
          } catch {}
        }
        return { userId, username: String(row.username || ""), firstName: String(row.first_name || ""), lastName: String(row.last_name || ""), rating: ledger ? Math.max(0, Number(ledger.rating) || 0) : 0, heroLevels };
      });
      return Response.json({ identities });
    }
    if (url.pathname === "/ranked/register" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const matchId = String(body.matchId || "");
      const players = Array.isArray(body.players) ? body.players.map(x => String(x || "")) : [];
      if (!/^[0-9a-f-]{36}$/i.test(matchId) || players.length !== 2 || players.some(x => !/^[0-9]{1,24}$/.test(x)) || players[0] === players[1]) return Response.json({error:"Invalid ranked match registration"},{status:400});
      const now = Date.now();
      for (const userId of players) {
        const exists = this.ctx.storage.sql.exec("SELECT user_id FROM ranked_ratings WHERE user_id=?", userId).toArray()[0];
        if (!exists) {
          const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", userId).toArray()[0];
          let profile = {}; try { profile = JSON.parse(row?.data_json || "{}"); } catch {}
          const legacyRating = 0; // Never bootstrap authoritative MMR from a client-writable legacy profile.
          this.ctx.storage.sql.exec("INSERT OR IGNORE INTO ranked_ratings (user_id,rating,wins,losses,matches,updated_at) VALUES (?,?,0,0,0,?)", userId, legacyRating, now);
        }
      }
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO ranked_matches (match_id,player_a,player_b,status,created_at) VALUES (?,?,?,'open',?)", matchId, players[0], players[1], now);
      const match = this.ctx.storage.sql.exec("SELECT player_a,player_b FROM ranked_matches WHERE match_id=?", matchId).toArray()[0];
      if (!match || !players.includes(match.player_a) || !players.includes(match.player_b)) return Response.json({error:"Ranked match registration conflict"},{status:409});
      return Response.json({ok:true});
    }
    if (url.pathname === "/ranked/report" && request.method === "POST") {
      // Defense in depth: no result-report endpoint may mutate MMR until
      // the server can independently validate the complete combat outcome.
      return Response.json(
        { error: "Ranked settlement is disabled pending server-side battle validation", code: "SERVER_RESULT_VALIDATION_REQUIRED" },
        { status: 403 },
      );
      const body = await request.json().catch(() => ({}));
      const matchId = String(body.matchId || ""), userId = String(body.userId || ""), result = String(body.result || "");
      let mainCharacterId=String(body.mainCharacterId||"").slice(0,100);
      // Use the server-saved primary squad member as a safe fallback. The
      // client can have a stale team snapshot when a ranked match is settled.
      const profileRow=this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?",userId).toArray()[0];
      let reportProfile={};try{reportProfile=JSON.parse(profileRow?.data_json||"{}");}catch{}
      const first=Array.isArray(reportProfile.team)?reportProfile.team.find(x=>typeof x==="string"&&x):"";
      // The first saved squad slot is authoritative. Older profiles may not
      // have an "owned" array, so do not discard a valid primary character ID.
      mainCharacterId=first||"";
      if (!/^[0-9a-f-]{36}$/i.test(matchId) || !/^[0-9]{1,24}$/.test(userId) || !["win","loss"].includes(result)) return Response.json({error:"Invalid ranked result report"},{status:400});
      const match = this.ctx.storage.sql.exec("SELECT player_a,player_b,status FROM ranked_matches WHERE match_id=?", matchId).toArray()[0];
      if (!match || ![match.player_a,match.player_b].includes(userId)) return Response.json({error:"Match or participant not found"},{status:404});
      if (match.status === "settled") return Response.json({ok:true,status:"settled",rows:this.ctx.storage.sql.exec("SELECT user_id,delta,rating_after,result FROM ranked_history WHERE match_id=?",matchId).toArray()});
      if (match.status === "disputed") return Response.json({ok:true,status:"disputed"});
      try { this.ctx.storage.sql.exec("INSERT INTO ranked_match_reports (match_id,user_id,result,main_character_id,created_at) VALUES (?,?,?,?,?)",matchId,userId,result,mainCharacterId,Date.now()); }
      catch { return Response.json({error:"Result already submitted for this match"},{status:409}); }
      const reports = this.ctx.storage.sql.exec("SELECT user_id,result,main_character_id FROM ranked_match_reports WHERE match_id=?",matchId).toArray();
      if (reports.length < 2) return Response.json({ok:true,status:"pending"});
      if (reports.length !== 2 || reports[0].result === reports[1].result) {
        this.ctx.storage.sql.exec("UPDATE ranked_matches SET status='disputed' WHERE match_id=? AND status='open'",matchId);
        return Response.json({ok:true,status:"disputed"});
      }
      const winnerId = reports.find(x => x.result === "win").user_id;
      const loserId = winnerId === match.player_a ? match.player_b : match.player_a;
      const rows = [match.player_a,match.player_b].map(id => this.ctx.storage.sql.exec("SELECT user_id,rating,wins,losses,matches FROM ranked_ratings WHERE user_id=?",id).toArray()[0]);
      if (rows.some(x => !x)) return Response.json({error:"Ranked rating ledger is unavailable"},{status:500});
      const byId = Object.fromEntries(rows.map(x => [x.user_id,x]));
      const winner = byId[winnerId], loser = byId[loserId];
      const group = rating => rating < 600 ? "Bronze" : rating < 1000 ? "Silver" : rating < 1400 ? "Gold" : rating < 1500 ? "Phoenix" : rating < 1600 ? "Ranger" : rating < 1700 ? "Champion" : rating < 1800 ? "Master" : rating < 2100 ? "Elite" : "The Legend";
      const gainFor = rating => ({Bronze:30,Silver:25,Gold:20,Phoenix:16,Ranger:13,Champion:10,Master:8,Elite:6,"The Legend":4})[group(rating)];
      const applyDelta = (rating,opponent,isWin) => {
        const matchup = Math.max(.75,Math.min(1.25,1+(opponent-rating)/1800));
        if (isWin) return Math.max(2,Math.round(gainFor(rating)*matchup));
        const loss = Math.min(30,4+Math.floor(rating/100)*2);
        return -Math.min(rating,Math.max(0,Math.round(loss/Math.max(.8,matchup))));
      };
      const winDelta = applyDelta(winner.rating,loser.rating,true);
      const lossDelta = applyDelta(loser.rating,winner.rating,false);
      const now = Date.now(), nextWinner = winner.rating + winDelta, nextLoser = Math.max(0,loser.rating + lossDelta);
      this.ctx.storage.sql.exec("UPDATE ranked_ratings SET rating=?,wins=wins+1,matches=matches+1,updated_at=? WHERE user_id=?",nextWinner,now,winnerId);
      this.ctx.storage.sql.exec("UPDATE ranked_ratings SET rating=?,losses=losses+1,matches=matches+1,updated_at=? WHERE user_id=?",nextLoser,now,loserId);
      this.ctx.storage.sql.exec("INSERT INTO ranked_history (match_id,user_id,opponent_id,result,delta,rating_after,created_at) VALUES (?,?,?,?,?,?,?),(?,?,?,?,?,?,?)",
        matchId,winnerId,loserId,"win",winDelta,nextWinner,now,matchId,loserId,winnerId,"loss",lossDelta,nextLoser,now);
      const seasonId = new Date(now).toISOString().slice(0,7);
      for (const [id,delta,isWin] of [[winnerId,winDelta,true],[loserId,lossDelta,false]]) {
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO season_ratings (season_id,user_id,rating,wins,matches,updated_at) VALUES (?,?,0,0,0,?)",seasonId,id,now);
        this.ctx.storage.sql.exec("UPDATE season_ratings SET rating=MAX(0,rating+?),wins=wins+?,matches=matches+1,updated_at=? WHERE season_id=? AND user_id=?",delta,isWin?1:0,now,seasonId,id);
        const profileRow=this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?",id).toArray()[0];
        let profile={};try{profile=JSON.parse(profileRow?.data_json||"{}");}catch{}
        profile.rating=id===winnerId?nextWinner:nextLoser;
        if(isWin){const report=reports.find(x=>String(x.user_id)===String(id)),heroId=String(report?.main_character_id||"");if(heroId){profile.heroStats=profile.heroStats&&typeof profile.heroStats==="object"?profile.heroStats:{};const hs=profile.heroStats[heroId]&&typeof profile.heroStats[heroId]==="object"?profile.heroStats[heroId]:(profile.heroStats[heroId]={matches:0,wins:0});hs.mmr=Math.max(0,Number(hs.mmr)||0)+delta;hs.matches=(Number(hs.matches)||0)+1;hs.wins=(Number(hs.wins)||0)+1;}}
        profile.onlineMatches=(Number(profile.onlineMatches)||0)+1;
        if(isWin){profile.onlineWins=(Number(profile.onlineWins)||0)+1;profile.modeStats=profile.modeStats||{};profile.modeWins=profile.modeWins||{};profile.modeStats.ranked=(Number(profile.modeStats.ranked)||0)+1;profile.modeWins.ranked=(Number(profile.modeWins.ranked)||0)+1;}
        else{profile.onlineLosses=(Number(profile.onlineLosses)||0)+1;profile.modeStats=profile.modeStats||{};profile.modeWins=profile.modeWins||{};profile.modeStats.ranked=(Number(profile.modeStats.ranked)||0)+1;}
        const hist=Array.isArray(profile.matchHistory)?profile.matchHistory:[];
        hist.unshift({ts:now,type:"ranked",modeName:"Рейтинговый бой",result:isWin?"win":"loss",ratingDelta:delta,ratingAfter:profile.rating,serverConfirmed:true,matchId});
        profile.matchHistory=hist.slice(0,30);
        this.ctx.storage.sql.exec("INSERT INTO profiles (telegram_id,data_json,updated_at) VALUES (?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET data_json=excluded.data_json,updated_at=excluded.updated_at",id,JSON.stringify(profile),now);
      }
      this.ctx.storage.sql.exec("UPDATE ranked_matches SET status='settled',settled_at=? WHERE match_id=? AND status='open'",now,matchId);
      return Response.json({ok:true,status:"settled",rows:this.ctx.storage.sql.exec("SELECT user_id,delta,rating_after,result FROM ranked_history WHERE match_id=?",matchId).toArray()});
    }
    if (url.pathname === "/ticket/consume" && request.method === "POST") {
      const body=await request.json().catch(()=>({}));
      const ticket=String(body.ticket||"");
      if(!/^[A-Za-z0-9_-]{40,80}$/.test(ticket))return Response.json({error:"Invalid ticket"},{status:401});
      const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(ticket));
      const tokenHash=[...new Uint8Array(digest)].map(v=>v.toString(16).padStart(2,"0")).join("");
      const rankedTicket=this.ctx.storage.sql.exec("SELECT user_id,expires_at FROM ranked_match_tickets WHERE token_hash=?",tokenHash).toArray()[0];
      if(rankedTicket){
        const now=Date.now();
        const changed=this.ctx.storage.sql.exec("UPDATE ranked_match_tickets SET consumed_at=? WHERE token_hash=? AND consumed_at=0 AND expires_at>?",now,tokenHash,now);
        if(changed.rowsWritten!==1)return Response.json({error:"Ranked ticket expired or already used"},{status:401});
        return Response.json({ok:true,kind:"ranked",userId:rankedTicket.user_id,mode:"ranked_duel"});
      }
      const partyTicket=this.ctx.storage.sql.exec("SELECT t.token_hash,t.room_id,t.user_id,t.mode,t.party_size,t.expires_at,t.consumed_at,r.mode AS arena_type FROM party_match_tickets t JOIN party_rooms r ON r.id=t.room_id WHERE t.token_hash=?",tokenHash).toArray()[0];
      if(partyTicket){
        if(partyTicket.arena_type==="ranked" && partyTicket.party_size>1)return Response.json({error:"Рейтинговый режим доступен только в одиночку. Покинь лобби с друзьями и запусти рейтинг отдельно."},{status:403});
        const now=Date.now();
        const changed=this.ctx.storage.sql.exec("UPDATE party_match_tickets SET consumed_at=? WHERE token_hash=? AND consumed_at=0 AND expires_at>?",now,tokenHash,now);
        if(changed.rowsWritten!==1)return Response.json({error:"Party ticket expired or already used"},{status:401});
        const used=this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM party_match_tickets WHERE room_id=? AND consumed_at>0",partyTicket.room_id).toArray()[0]?.n||0;
        if(used>=partyTicket.party_size)this.ctx.storage.sql.exec("UPDATE party_rooms SET status='connecting',updated_at=? WHERE id=? AND status='queueing'",now,partyTicket.room_id);
        return Response.json({ok:true,kind:"party",partyId:partyTicket.room_id,partySize:partyTicket.party_size,userId:partyTicket.user_id,mode:partyTicket.mode,arenaType:partyTicket.arena_type});
      }
      const now=Date.now();
      const changed=this.ctx.storage.sql.exec("UPDATE match_tickets SET consumed_at=? WHERE token_hash=? AND consumed_at=0 AND expires_at>?",now,tokenHash,now);
      if(changed.rowsWritten!==1)return Response.json({error:"Ticket expired or already used"},{status:401});
      const row=this.ctx.storage.sql.exec("SELECT t.invite_id,t.user_id,t.peer_id,t.mode,i.status,i.created_at FROM match_tickets t JOIN battle_invites i ON i.id=t.invite_id WHERE t.token_hash=?",tokenHash).toArray()[0];
      if(!row||row.status!=="accepted"||row.created_at<now-300000)return Response.json({error:"Invite is no longer active"},{status:401});
      const used=this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM match_tickets WHERE invite_id=? AND consumed_at>0",row.invite_id).toArray()[0]?.n||0;
      if(used>=2)this.ctx.storage.sql.exec("UPDATE battle_invites SET status='matched',updated_at=? WHERE id=? AND status='accepted'",now,row.invite_id);
      return Response.json({ok:true,inviteId:row.invite_id,userId:row.user_id,peerId:row.peer_id,mode:row.mode});
    }
    if (url.pathname === "/session/create" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const user = body?.user;
      if (!user || !/^\d{1,24}$/.test(String(user.id))) return Response.json({ error: "Invalid user" }, { status: 400 });
      const now = Date.now();
      const startParam = typeof body?.startParam === "string" ? body.startParam : "";
      let existing = null;
      let referralCode = "";
      this.ctx.storage.transactionSync(() => {
        existing = this.ctx.storage.sql.exec("SELECT telegram_id,created_at FROM users WHERE telegram_id = ?", String(user.id)).toArray()[0];
        this.ctx.storage.sql.exec(
          "INSERT INTO users (telegram_id, username, first_name, last_name, photo_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name, last_name=excluded.last_name, photo_url=excluded.photo_url, updated_at=excluded.updated_at",
          String(user.id), user.username || "", user.firstName || "", user.lastName || "", user.photoUrl || "", now, now
        );
        this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO profiles (telegram_id,data_json,updated_at) VALUES (?,?,?)",
          String(user.id), JSON.stringify({ coins: 200, crystals: 1200, accountXp: 0, owned: ["kael", "vega", "dorn"], team: ["kael", "vega", "dorn"], heroProgress: {}, heroUpgrades: {}, skinOwned: [], skinEquipped: {}, unlockedFrames: [], unlockedTitles: [], activeTitle: "", stage: 1, cleared: {}, rating: 0 }), now
        );
        referralCode = ensureReferralCode(this.ctx.storage, String(user.id), now);
        if (!existing && startParam) {
          const attribution = createReferralAttribution(this.ctx.storage, {
            referredId: String(user.id), referralCode: startParam, now,
          });
        }
        // Retry safely for an existing immutable attribution. The reward ledger
        // makes registration grants exactly-once and repairs older missed grants.
        grantReferralRegistrationCoins(this.ctx.storage, { referredId: String(user.id), now });
      });
      // Optional reference-account grant. A mutable Telegram username must not
      // be used as an authorization key; the immutable Telegram ID is supplied
      // by the deployment owner and the grant is disabled when it is absent.
      const referenceAccountId = String(this.env?.REFERENCE_ACCOUNT_TELEGRAM_ID || "");
      if (/^[0-9]{1,24}$/.test(referenceAccountId) && String(user.id) === referenceAccountId) {
        this.ctx.storage.transactionSync(() => {
        const profileRow = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", String(user.id)).toArray()[0];
        let profile = {}; try { profile = JSON.parse(profileRow?.data_json || "{}"); } catch {}
        let profileChanged = false;

        // Preserve the previously granted account level 120; do not lower account XP.
        if (profile._referenceLevel120Granted !== 1) {
          let targetAccountXp = 0;
          for (let level = 1; level < 120; level++) targetAccountXp += level === 1 ? 250 : 250 + level * 75;
          profile.accountXp = Math.max(Number(profile.accountXp) || 0, targetAccountXp);
          profile._referenceLevel120Granted = 1;
          profileChanged = true;
        }

        // Grant level 120 mastery to Pravosudie specifically, without changing other heroes.
        if (profile._pravosudieLevel120Granted !== 1) {
          profile.heroProgress = profile.heroProgress && typeof profile.heroProgress === "object" ? profile.heroProgress : {};
          const hero = profile.heroProgress.pravosudie && typeof profile.heroProgress.pravosudie === "object"
            ? profile.heroProgress.pravosudie : { xp: 0, skillPoints: 0 };
          const getHeroLevel = (value) => {
            let xp = Math.max(0, Number(value) || 0), level = 1, need = 100;
            while (level < 150 && xp >= need) {
              xp -= need;
              level++;
              need = 100 + level * 45;
            }
            return level;
          };
          let targetHeroXp = 0;
          for (let level = 1; level < 120; level++) targetHeroXp += level === 1 ? 100 : 100 + level * 45;
          const previousLevel = getHeroLevel(hero.xp);
          hero.xp = Math.max(0, Number(hero.xp) || 0, targetHeroXp);
          const gainedLevels = Math.max(0, getHeroLevel(hero.xp) - previousLevel);
          hero.skillPoints = Math.max(0, Number(hero.skillPoints) || 0) + gainedLevels;
          profile.heroProgress.pravosudie = hero;
          profile._pravosudieLevel120Granted = 1;
          profileChanged = true;
        }



        if (profileChanged) {
          this.ctx.storage.sql.exec(
            "INSERT INTO profiles (telegram_id,data_json,updated_at) VALUES (?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET data_json=excluded.data_json,updated_at=excluded.updated_at",
            String(user.id), JSON.stringify(profile), now
          );
        }
        });
      }
      const rawToken = new Uint8Array(32);
      crypto.getRandomValues(rawToken);
      const token = btoa(String.fromCharCode(...rawToken)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
      const tokenHash = [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, "0")).join("");
      const expiresAt = now + 30 * 24 * 60 * 60 * 1000;
      try { this.ctx.storage.sql.exec("DELETE FROM sessions WHERE expires_at < ?", now); } catch {}
      this.ctx.storage.sql.exec("INSERT INTO sessions (token_hash, telegram_id, expires_at) VALUES (?, ?, ?)", tokenHash, String(user.id), expiresAt);
      return Response.json({ token, expiresAt, referralCode, user: { id: String(user.id), username: user.username || "", firstName: user.firstName || "", lastName: user.lastName || "", photoUrl: user.photoUrl || "", createdAt: Number(existing?.created_at || now) }, isNew: !existing });
    }
    if (url.pathname.startsWith("/social")) {
      const auth = request.headers.get("authorization") || "";
      const token = auth.replace(/^Bearer\s+/i, "");
      if (!token || token.length > 256) return Response.json({ error: "Unauthorized" }, { status: 401 });
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
      const tokenHash = [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, "0")).join("");
      const session = this.ctx.storage.sql.exec("SELECT telegram_id FROM sessions WHERE token_hash = ? AND expires_at > ?", tokenHash, Date.now()).toArray()[0];
      if (!session) return Response.json({ error: "Session expired" }, { status: 401 });
      const me = session.telegram_id, now = Date.now(), path = url.pathname;
      this.grantSeasonReward(me,now);
      const body = request.method === "GET" ? {} : await request.json().catch(() => ({}));
      if (path === "/social/referrals/claim" && request.method === "POST") {
        const result = this.ctx.storage.transactionSync(() => claimReferralRewards(this.ctx.storage, { telegramId: me, now }));
        if (!result) return Response.json({ error: "Invalid referral claim" }, { status: 400 });
        return Response.json(result);
      }
      if (path === "/social/referrals" && request.method === "GET") {
        const code = this.ctx.storage.transactionSync(() => ensureReferralCode(this.ctx.storage, me, now));
        const countRow = this.ctx.storage.sql.exec(
          "SELECT COUNT(*) AS invite_count FROM referral_attributions WHERE referrer_id=?",
          me
        ).toArray()[0];
        const totals = this.ctx.storage.sql.exec(
          "SELECT COALESCE(SUM(CASE WHEN currency='coins' THEN amount ELSE 0 END),0) AS registration_coins, " +
          "COALESCE(SUM(CASE WHEN currency='meteors' THEN amount ELSE 0 END),0) AS meteor_meteors " +
          "FROM referral_pending_rewards WHERE telegram_id=? AND claimed_at=0 AND cancelled_at=0",
          me
        ).toArray()[0] || {};
        const debtRow = this.ctx.storage.sql.exec(
          "SELECT balance FROM referral_meteor_debts WHERE telegram_id=?",
          me
        ).toArray()[0];
        const referrals = this.ctx.storage.sql.exec(
          "SELECT a.created_at,u.username,u.first_name, " +
          "COALESCE(SUM(CASE WHEN r.reward_type='registration_coins' THEN r.amount ELSE 0 END),0) AS registration_coins, " +
          "COALESCE(SUM(CASE WHEN r.currency='meteors' THEN r.amount ELSE 0 END),0) AS meteor_meteors " +
          "FROM referral_attributions a JOIN users u ON u.telegram_id=a.referred_id " +
          "LEFT JOIN referral_rewards r ON r.referrer_id=a.referrer_id AND r.referred_id=a.referred_id " +
          "WHERE a.referrer_id=? GROUP BY a.referred_id,a.created_at,u.username,u.first_name " +
          "ORDER BY a.created_at DESC LIMIT 50",
          me
        ).toArray().map((row) => ({
          username: row.username || "",
          firstName: row.first_name || "",
          createdAt: Number(row.created_at) || 0,
          registrationCoins: Number(row.registration_coins) || 0,
          meteorMeteors: Number(row.meteor_meteors) || 0,
        }));
        return Response.json({
          code,
          inviteCount: Number(countRow?.invite_count) || 0,
          registrationCoins: Number(totals.registration_coins) || 0,
          meteorMeteors: Number(totals.meteor_meteors) || 0,
          meteorDebt: Number(debtRow?.balance) || 0,
          referrals,
        });
      }
      const getPrivacy = (userId) => {
        const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", String(userId)).toArray()[0];
        let p = {}; try { p = JSON.parse(row?.data_json || "{}").privacy || {}; } catch {}
        return {
          partyInvites: ["all","friends","clan","none"].includes(p.partyInvites) ? p.partyInvites : "all",
          clanInvites: ["all","friends","none"].includes(p.clanInvites) ? p.clanInvites : "all",
          friendRequests: ["all","none"].includes(p.friendRequests) ? p.friendRequests : "all",
          battleInvites: ["all","friends","clan","none"].includes(p.battleInvites) ? p.battleInvites : "all",
          profileView: ["all","friends","clan","none"].includes(p.profileView) ? p.profileView : "all"
        };
      };
      const checkPrivacyAllow = (fromId, toId, mode) => {
        if (mode === "all") return true;
        if (mode === "none") return false;
        if (mode === "friends") {
          return !!this.ctx.storage.sql.exec("SELECT id FROM friend_requests WHERE status='accepted' AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?))", fromId, toId, toId, fromId).toArray()[0];
        }
        if (mode === "clan") {
          return !!this.ctx.storage.sql.exec("SELECT a.clan_id FROM clan_members a JOIN clan_members b ON a.clan_id=b.clan_id WHERE a.telegram_id=? AND b.telegram_id=?", fromId, toId).toArray()[0];
        }
        return true;
      };
      const userCard = (row) => {
        let profile={};try{profile=JSON.parse(row.data_json||"{}");}catch{}
        if(!row.data_json){const saved=this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?",row.telegram_id).toArray()[0];try{profile=JSON.parse(saved?.data_json||"{}");}catch{}}
        let xp=Math.max(0,Number(profile.accountXp)||0),level=1,need=250;while(level<150&&xp>=need){xp-=need;level++;need=250+level*75;}
        const rating=Math.max(0,Number.isFinite(Number(profile.rating))?Math.round(Number(profile.rating)):0);
        return { id: row.telegram_id, username: row.username || "", firstName: row.first_name || "", photoUrl: row.photo_url || "", online: Number(row.presence_at || 0) > now - 45000, frameId:String(profile.profileFrameId||""), level, rating };
      };
      const roomCard = (roomId) => {
        const room = this.ctx.storage.sql.exec("SELECT id,leader_id,visibility,status,mode,created_at FROM party_rooms WHERE id=? AND status IN ('open','queueing','connecting')", roomId).toArray()[0];
        if (!room) return null;
        const members = this.ctx.storage.sql.exec(
          "SELECT u.telegram_id,u.username,u.first_name,u.photo_url,u.presence_at,m.ready,m.joined_at,p.data_json FROM party_members m JOIN users u ON u.telegram_id=m.telegram_id LEFT JOIN profiles p ON p.telegram_id=u.telegram_id WHERE m.room_id=? ORDER BY CASE WHEN m.telegram_id=? THEN 0 ELSE 1 END,m.joined_at",
          roomId, room.leader_id
        ).toArray().map(r => { let profile={}; try { profile=JSON.parse(r.data_json||"{}"); } catch {} return { ...userCard(r), ready: !!r.ready, roster:Array.isArray(profile.team)?profile.team.filter(id=>typeof id==="string").slice(0,3):[] }; });
        return { id: room.id, leaderId: room.leader_id, visibility: room.visibility, status: room.status, mode: room.mode || "", createdAt: room.created_at, members };
      };
      if (path === "/social/ranked/ticket" && request.method === "POST") {
        const raw = new Uint8Array(32); crypto.getRandomValues(raw);
        const ticket = btoa(String.fromCharCode(...raw)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
        const hashBytes = new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(ticket)));
        const tokenHash = [...hashBytes].map(v=>v.toString(16).padStart(2,"0")).join("");
        this.ctx.storage.sql.exec("DELETE FROM ranked_match_tickets WHERE expires_at<? OR consumed_at>0",now-60000);
        this.ctx.storage.sql.exec("INSERT INTO ranked_match_tickets (token_hash,user_id,expires_at,consumed_at) VALUES (?,?,?,0)",tokenHash,me,now+90000);
        return Response.json({ok:true,ticket,expiresAt:now+90000});
      }
      if (path === "/social/rooms" && request.method === "GET") {
        const ownMembership = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?", me).toArray()[0];
        const room = ownMembership ? roomCard(ownMembership.room_id) : null;
        const invites = this.ctx.storage.sql.exec(
          "SELECT i.id,i.room_id,i.created_at,u.telegram_id,u.username,u.first_name,c.visibility,c.mode,(SELECT COUNT(*) FROM party_members pm WHERE pm.room_id=i.room_id) AS members FROM party_invites i JOIN users u ON u.telegram_id=i.from_id JOIN party_rooms c ON c.id=i.room_id WHERE i.to_id=? AND i.status='pending' AND c.status='open' AND i.created_at>? ORDER BY i.created_at DESC LIMIT 20",
          me, now - 120000
        ).toArray().map(r => ({ id:r.id, roomId:r.room_id, createdAt:r.created_at, from:userCard(r), visibility:r.visibility, mode:r.mode, members:r.members }));
        const publicRooms = this.ctx.storage.sql.exec(
          "SELECT r.id,r.leader_id,r.visibility,r.mode,r.created_at,(SELECT COUNT(*) FROM party_members m WHERE m.room_id=r.id) AS members,u.username,u.first_name FROM party_rooms r JOIN users u ON u.telegram_id=r.leader_id WHERE r.status='open' AND r.visibility IN ('public','friends') AND r.id<>? AND (r.visibility='public' OR EXISTS (SELECT 1 FROM friend_requests f WHERE f.status='accepted' AND ((f.from_id=? AND f.to_id=r.leader_id) OR (f.to_id=? AND f.from_id=r.leader_id)))) ORDER BY r.updated_at DESC LIMIT 20",
          room?.id || "", me, me
        ).toArray().map(r => ({ id:r.id, leaderId:r.leader_id, leader:r.username || r.first_name || "Игрок", mode:r.mode || "", members:r.members, createdAt:r.created_at }));
        return Response.json({ room, invites, publicRooms });
      }
      if (path === "/social/rooms/create" && request.method === "POST") {
        const visibility = ["public","friends","private"].includes(body.visibility) ? body.visibility : "private";
        const current = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?", me).toArray()[0];
        if (current) return Response.json({ error:"Сначала покинь текущее лобби" }, { status:409 });
        const id = crypto.randomUUID();
        this.ctx.storage.sql.exec("INSERT INTO party_rooms (id,leader_id,visibility,status,mode,created_at,updated_at) VALUES (?,?,?,'open','',?,?)", id, me, visibility, now, now);
        this.ctx.storage.sql.exec("INSERT INTO party_members (room_id,telegram_id,ready,joined_at) VALUES (?,?,1,?)", id, me, now);
        return Response.json({ ok:true, room:roomCard(id) });
      }
      if (path === "/social/rooms/invite" && request.method === "POST") {
        const target = String(body.target || body.friendId || "").trim().slice(0,24);
        const membership = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?", me).toArray()[0];
        if (!membership) return Response.json({ error:"Сначала создай лобби" }, { status:409 });
        const room = this.ctx.storage.sql.exec("SELECT leader_id,status,mode FROM party_rooms WHERE id=?", membership.room_id).toArray()[0];
        if (!room || room.status !== "open" || room.leader_id !== me) return Response.json({ error:"Приглашать может только лидер открытого лобби" }, { status:403 });
        const targetUser = this.ctx.storage.sql.exec("SELECT telegram_id FROM users WHERE telegram_id=?", target).toArray()[0];
        if (!targetUser || target === me) return Response.json({ error:"Игрок не найден" }, { status:404 });
        const tPriv = getPrivacy(target);
        if (!checkPrivacyAllow(me, target, tPriv.partyInvites)) return Response.json({ error:"Игрок ограничил приглашения в лобби в настройках конфиденциальности" }, { status:403 });
        const already = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?", target).toArray()[0];
        if (already) return Response.json({ error:"Игрок уже находится в лобби" }, { status:409 });
        const size = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM party_members WHERE room_id=?", membership.room_id).toArray()[0]?.n || 0;
        const roomLimit=({ranked:1,team:2,tournament:2,survival:3,raid:3,royale:6})[room.mode]||6;
        if (size >= roomLimit) return Response.json({ error:"В выбранном режиме больше нет мест" }, { status:409 });
        const pending = this.ctx.storage.sql.exec("SELECT id FROM party_invites WHERE room_id=? AND to_id=? AND status='pending' AND created_at>?", membership.room_id,target,now-120000).toArray()[0];
        if (pending) return Response.json({ error:"Приглашение уже отправлено" }, { status:409 });
        const id = crypto.randomUUID();
        this.ctx.storage.sql.exec("INSERT INTO party_invites (id,room_id,from_id,to_id,status,created_at,updated_at) VALUES (?,?,?,?,'pending',?,?)", id,membership.room_id,me,target,now,now);
        this.ctx.storage.sql.exec("UPDATE party_rooms SET updated_at=? WHERE id=?",now,membership.room_id);
        return Response.json({ ok:true, inviteId:id, expiresAt:now+120000 });
      }
      if (path === "/social/rooms/respond" && request.method === "POST") {
        const id = String(body.inviteId || "").slice(0,64), accept = body.accept === true;
        const invite = this.ctx.storage.sql.exec("SELECT i.id,i.room_id,i.created_at,r.status,r.visibility,r.mode FROM party_invites i JOIN party_rooms r ON r.id=i.room_id WHERE i.id=? AND i.to_id=? AND i.status='pending'",id,me).toArray()[0];
        if (!invite) return Response.json({ error:"Приглашение уже недействительно" }, { status:404 });
        if (invite.created_at < now-120000 || invite.status !== "open") {
          this.ctx.storage.sql.exec("UPDATE party_invites SET status='expired',updated_at=? WHERE id=?",now,id);
          return Response.json({ error:"Время приглашения истекло или лобби закрыто" }, { status:410 });
        }
        if (accept) {
          const current = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
          if (current) return Response.json({ error:"Сначала покинь текущее лобби" }, { status:409 });
          const size = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM party_members WHERE room_id=?",invite.room_id).toArray()[0]?.n || 0;
          const roomLimit=({ranked:1,team:2,tournament:2,survival:3,raid:3,royale:6})[invite.mode]||6;
          if (size >= roomLimit) return Response.json({ error:"В выбранном режиме больше нет мест" }, { status:409 });
          this.ctx.storage.sql.exec("INSERT INTO party_members (room_id,telegram_id,ready,joined_at) VALUES (?,?,0,?)",invite.room_id,me,now);
        }
        this.ctx.storage.sql.exec("UPDATE party_invites SET status=?,updated_at=? WHERE id=? AND to_id=? AND status='pending'",accept?"accepted":"declined",now,id,me);
        this.ctx.storage.sql.exec("UPDATE party_rooms SET updated_at=? WHERE id=?",now,invite.room_id);
        return Response.json({ ok:true, accepted:accept, room:accept?roomCard(invite.room_id):null });
      }
      if (path === "/social/rooms/join-public" && request.method === "POST") {
        const roomId = String(body.roomId || "").slice(0,64);
        const room = this.ctx.storage.sql.exec("SELECT id,leader_id,visibility,mode FROM party_rooms WHERE id=? AND status='open' AND visibility IN ('public','friends')",roomId).toArray()[0];
        if (!room) return Response.json({ error:"Открытое лобби не найдено" }, { status:404 });
        if (room.visibility === "friends") { const friend = this.ctx.storage.sql.exec("SELECT id FROM friend_requests WHERE status='accepted' AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?))",me,room.leader_id,room.leader_id,me).toArray()[0]; if (!friend) return Response.json({ error:"Это лобби доступно только друзьям лидера" }, { status:403 }); }
        const current = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        if (current) return Response.json({ error:"Сначала покинь текущее лобби" }, { status:409 });
        const size = this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM party_members WHERE room_id=?",roomId).toArray()[0]?.n || 0;
        const roomLimit=({ranked:1,team:2,tournament:2,survival:3,raid:3,royale:6})[room.mode]||6;
        if (size >= roomLimit) return Response.json({ error:"В выбранном режиме больше нет мест" }, { status:409 });
        this.ctx.storage.sql.exec("INSERT INTO party_members (room_id,telegram_id,ready,joined_at) VALUES (?,?,0,?)",roomId,me,now);
        this.ctx.storage.sql.exec("UPDATE party_rooms SET updated_at=? WHERE id=?",now,roomId);
        return Response.json({ ok:true, room:roomCard(roomId) });
      }
      if (path === "/social/rooms/disband" && request.method === "POST") {
        const membership = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        if (!membership) return Response.json({ error:"Ты не состоишь в лобби" }, { status:404 });
        const room = this.ctx.storage.sql.exec("SELECT leader_id FROM party_rooms WHERE id=?",membership.room_id).toArray()[0];
        if (!room || room.leader_id !== me) return Response.json({ error:"Только лидер может расформировать лобби" }, { status:403 });
        this.ctx.storage.sql.exec("DELETE FROM party_match_tickets WHERE room_id=?",membership.room_id);
        this.ctx.storage.sql.exec("DELETE FROM party_members WHERE room_id=?",membership.room_id);
        this.ctx.storage.sql.exec("DELETE FROM party_rooms WHERE id=?",membership.room_id);
        return Response.json({ ok:true, disbanded:true });
      }
      if (path === "/social/rooms/leave" && request.method === "POST") {
        const membership = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        if (!membership) return Response.json({ error:"Ты не состоишь в лобби" }, { status:404 });
        const room = this.ctx.storage.sql.exec("SELECT leader_id FROM party_rooms WHERE id=?",membership.room_id).toArray()[0];
        this.ctx.storage.sql.exec("DELETE FROM party_members WHERE room_id=? AND telegram_id=?",membership.room_id,me);
        this.ctx.storage.sql.exec("DELETE FROM party_match_tickets WHERE room_id=? AND user_id=?",membership.room_id,me);
        const remaining = this.ctx.storage.sql.exec("SELECT telegram_id FROM party_members WHERE room_id=? ORDER BY joined_at LIMIT 1",membership.room_id).toArray()[0];
        if (!remaining) this.ctx.storage.sql.exec("DELETE FROM party_rooms WHERE id=?",membership.room_id);
        else if (room?.leader_id === me) this.ctx.storage.sql.exec("UPDATE party_rooms SET leader_id=?,updated_at=? WHERE id=?",remaining.telegram_id,now,membership.room_id);
        else this.ctx.storage.sql.exec("UPDATE party_rooms SET updated_at=? WHERE id=?",now,membership.room_id);
        return Response.json({ ok:true, leaderTransferred:!!remaining && room?.leader_id===me });
      }
      if (path === "/social/rooms/kick" && request.method === "POST") {
        const target = String(body.target || "").slice(0,24);
        const membership = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        const room = membership && this.ctx.storage.sql.exec("SELECT leader_id FROM party_rooms WHERE id=?",membership.room_id).toArray()[0];
        if (!room || room.leader_id !== me) return Response.json({ error:"Только лидер может исключать участников" }, { status:403 });
        if (target === me) return Response.json({ error:"Лидер не может исключить себя" }, { status:400 });
        const removed = this.ctx.storage.sql.exec("DELETE FROM party_members WHERE room_id=? AND telegram_id=?",membership.room_id,target);
        this.ctx.storage.sql.exec("DELETE FROM party_match_tickets WHERE room_id=? AND user_id=?",membership.room_id,target);
        if (removed.rowsWritten !== 1) return Response.json({ error:"Участник не найден" }, { status:404 });
        this.ctx.storage.sql.exec("UPDATE party_rooms SET updated_at=? WHERE id=?",now,membership.room_id);
        return Response.json({ ok:true, room:roomCard(membership.room_id) });
      }
      if (path === "/social/rooms/settings" && request.method === "POST") {
        const membership = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        const room = membership && this.ctx.storage.sql.exec("SELECT leader_id FROM party_rooms WHERE id=?",membership.room_id).toArray()[0];
        if (!room || room.leader_id !== me) return Response.json({ error:"Настройки меняет только лидер" }, { status:403 });
        const roomStatus = this.ctx.storage.sql.exec("SELECT status FROM party_rooms WHERE id=?",membership.room_id).toArray()[0]?.status;
        if (roomStatus && roomStatus !== "open" && body.mode !== undefined) return Response.json({ error:"Подбор уже запущен" }, { status:409 });
        const visibility = ["public","friends","private"].includes(body.visibility) ? body.visibility : null;
        const modeValue = typeof body.mode === "string" && ["ranked","team","survival","royale","raid","tournament"].includes(body.mode) ? body.mode : null;
        if (visibility && modeValue) this.ctx.storage.sql.exec("UPDATE party_rooms SET visibility=?,mode=?,updated_at=? WHERE id=?",visibility,modeValue,now,membership.room_id);
        else if (visibility) this.ctx.storage.sql.exec("UPDATE party_rooms SET visibility=?,updated_at=? WHERE id=?",visibility,now,membership.room_id);
        else if (modeValue) this.ctx.storage.sql.exec("UPDATE party_rooms SET mode=?,updated_at=? WHERE id=?",modeValue,now,membership.room_id);
        else return Response.json({ error:"Нет настроек для изменения" }, { status:400 });
        return Response.json({ ok:true, room:roomCard(membership.room_id) });
      }
      if (path === "/social/rooms/start" && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        const room=membership&&this.ctx.storage.sql.exec("SELECT leader_id,status FROM party_rooms WHERE id=?",membership.room_id).toArray()[0];
        if(!room||room.leader_id!==me)return Response.json({error:"Запустить подбор может только лидер лобби"},{status:403});
        if(room.status!=="open")return Response.json({error:"Подбор для этого лобби уже запущен"},{status:409});
        const modeValue=String(body.mode||"");
        const limits={ranked:2,team:2,tournament:2,survival:3,raid:3,royale:6};
        const target=limits[modeValue];
        if(!target)return Response.json({error:"Неизвестный онлайн-режим"},{status:400});
        const members=this.ctx.storage.sql.exec("SELECT telegram_id,ready FROM party_members WHERE room_id=? ORDER BY joined_at",membership.room_id).toArray();
        if(modeValue==="ranked" && members.length>1)return Response.json({error:"Рейтинговый режим доступен только в одиночку. Покинь лобби с друзьями и запусти рейтинг отдельно."},{status:409});
        if(members.length>target)return Response.json({error:"Для выбранного режима слишком много участников. Убери лишних игроков из отряда."},{status:409});
        if(members.some(m=>!m.ready))return Response.json({error:"Не все участники готовы"},{status:409});
        this.ctx.storage.sql.exec("UPDATE party_rooms SET status='queueing',mode=?,updated_at=? WHERE id=?",modeValue,now,membership.room_id);
        this.ctx.storage.sql.exec("DELETE FROM party_match_tickets WHERE room_id=?",membership.room_id);
        return Response.json({ok:true,room:roomCard(membership.room_id),partySize:members.length,playersNeeded:target});
      }
      if (path === "/social/rooms/ticket" && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership)return Response.json({error:"Ты не состоишь в лобби"},{status:404});
        const room=this.ctx.storage.sql.exec("SELECT mode,status FROM party_rooms WHERE id=?",membership.room_id).toArray()[0];
        if(!room||room.status!=="queueing")return Response.json({error:"Лидер ещё не запустил подбор"},{status:409});
        const count=this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM party_members WHERE room_id=?",membership.room_id).toArray()[0]?.n||0;
        if(room.mode==="ranked" && count>1)return Response.json({error:"Рейтинговый режим доступен только в одиночку. Покинь лобби с друзьями и запусти рейтинг отдельно."},{status:403});
        const queueMode=({ranked:"ranked_duel",team:"ranked_duel",tournament:"ranked_duel",survival:"boss_coop",raid:"boss_coop",royale:"battle_royale"})[room.mode];
        if(!queueMode)return Response.json({error:"Неизвестный режим лобби"},{status:400});
        const existing=this.ctx.storage.sql.exec("SELECT ticket,expires_at,consumed_at FROM party_match_tickets WHERE room_id=? AND user_id=?",membership.room_id,me).toArray()[0];
        if(existing){
          if(existing.consumed_at)return Response.json({error:"Подключение к подбору уже выполняется"},{status:409});
          if(existing.expires_at>now)return Response.json({ok:true,ticket:existing.ticket,mode:queueMode,arenaType:room.mode,partyId:membership.room_id,partySize:count,expiresAt:existing.expires_at});
          this.ctx.storage.sql.exec("DELETE FROM party_match_tickets WHERE room_id=? AND user_id=?",membership.room_id,me);
        }
        const raw=new Uint8Array(32);crypto.getRandomValues(raw);
        const ticket=btoa(String.fromCharCode(...raw)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
        const hashBytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(ticket)));
        const hash=[...hashBytes].map(v=>v.toString(16).padStart(2,"0")).join("");
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO party_match_tickets (token_hash,ticket,room_id,user_id,mode,party_size,expires_at,consumed_at) VALUES (?,?,?,?,?,?,?,0)",hash,ticket,membership.room_id,me,queueMode,count,now+90000);
        return Response.json({ok:true,ticket,mode:queueMode,arenaType:room.mode,partyId:membership.room_id,partySize:count,expiresAt:now+90000});
      }
      if (path === "/social/rooms/cancel" && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        const room=membership&&this.ctx.storage.sql.exec("SELECT leader_id,status FROM party_rooms WHERE id=?",membership.room_id).toArray()[0];
        if(!room||room.leader_id!==me)return Response.json({error:"Отменить подбор может только лидер"},{status:403});
        this.ctx.storage.sql.exec("UPDATE party_rooms SET status='open',updated_at=? WHERE id=?",now,membership.room_id);
        this.ctx.storage.sql.exec("DELETE FROM party_match_tickets WHERE room_id=?",membership.room_id);
        return Response.json({ok:true});
      }
      if (path === "/social/rooms/finish" && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership)return Response.json({error:"Ты не состоишь в лобби"},{status:404});
        const room=this.ctx.storage.sql.exec("SELECT status FROM party_rooms WHERE id=?",membership.room_id).toArray()[0];
        if(room?.status==="connecting"){
          this.ctx.storage.sql.exec("UPDATE party_rooms SET status='open',updated_at=? WHERE id=? AND status='connecting'",now,membership.room_id);
          this.ctx.storage.sql.exec("DELETE FROM party_match_tickets WHERE room_id=?",membership.room_id);
        }
        return Response.json({ok:true});
      }
      if (path === "/social/rooms/ready" && request.method === "POST") {
        const ready = body.ready === true;
        const membership = this.ctx.storage.sql.exec("SELECT room_id FROM party_members WHERE telegram_id=?",me).toArray()[0];
        if (!membership) return Response.json({ error:"Ты не состоишь в лобби" }, { status:404 });
        this.ctx.storage.sql.exec("UPDATE party_members SET ready=? WHERE room_id=? AND telegram_id=?",ready?1:0,membership.room_id,me);
        this.ctx.storage.sql.exec("UPDATE party_rooms SET updated_at=? WHERE id=?",now,membership.room_id);
        return Response.json({ ok:true, room:roomCard(membership.room_id) });
      }
      if (path === "/social/presence" && request.method === "POST") {
        this.ctx.storage.sql.exec("UPDATE users SET presence_at=? WHERE telegram_id=?", now, me);
        return Response.json({ ok: true, onlineUntil: now + 45000 });
      }
      if (path === "/social" && request.method === "GET") {
        const friends = this.ctx.storage.sql.exec(
          "SELECT u.telegram_id,u.username,u.first_name,u.photo_url,u.presence_at FROM friend_requests f JOIN users u ON u.telegram_id=CASE WHEN f.from_id=? THEN f.to_id ELSE f.from_id END WHERE (f.from_id=? OR f.to_id=?) AND f.status='accepted' ORDER BY u.first_name,u.username",
          me,me,me
        ).toArray().map(userCard);
        const incoming = this.ctx.storage.sql.exec("SELECT f.id,u.telegram_id,u.username,u.first_name,u.photo_url FROM friend_requests f JOIN users u ON u.telegram_id=f.from_id WHERE f.to_id=? AND f.status='pending' ORDER BY f.created_at DESC",me).toArray().map(r=>({requestId:r.id,user:userCard(r)}));
        const outgoing = this.ctx.storage.sql.exec("SELECT f.id,u.telegram_id,u.username,u.first_name,u.photo_url FROM friend_requests f JOIN users u ON u.telegram_id=f.to_id WHERE f.from_id=? AND f.status='pending' ORDER BY f.created_at DESC",me).toArray().map(r=>({requestId:r.id,user:userCard(r)}));
        const parseCustomRoles = (raw) => { try { const a = JSON.parse(raw || "[]"); return Array.isArray(a) ? a.filter(r => r && typeof r.id === "string" && typeof r.name === "string").slice(0, 12) : []; } catch { return []; } };
        const clanRow = this.ctx.storage.sql.exec("SELECT c.id,c.name,c.tag,c.owner_id,c.description,c.avatar_url,c.visibility,c.rating,c.custom_roles,COALESCE(c.member_limit,50) AS member_limit,m.role,(SELECT COUNT(*) FROM clan_members cm WHERE cm.clan_id=c.id) AS members FROM clan_members m JOIN clans c ON c.id=m.clan_id WHERE m.telegram_id=?",me).toArray()[0] || null;
        const clanRatings=clanRow?this.ctx.storage.sql.exec("SELECT p.data_json FROM clan_members m LEFT JOIN profiles p ON p.telegram_id=m.telegram_id WHERE m.clan_id=?",clanRow.id).toArray():[];
        const clanRating=clanRatings.reduce((sum,x)=>{let n=0;try{const v=Number(JSON.parse(x.data_json||"{}").rating);n=Number.isFinite(v)?Math.max(0,v):0;}catch{}return sum+n;},0);
        const clan = clanRow ? {id:clanRow.id,name:clanRow.name,tag:clanRow.tag,description:clanRow.description,avatarUrl:clanRow.avatar_url,visibility:clanRow.visibility,rating:clanRating,ownerId:clanRow.owner_id,role:clanRow.role,members:clanRow.members,memberLimit:Math.max(CLAN_BASE_MEMBER_LIMIT,Number(clanRow.member_limit)||CLAN_BASE_MEMBER_LIMIT),customRoles:parseCustomRoles(clanRow.custom_roles)} : null;
        const clanInvites = this.ctx.storage.sql.exec("SELECT i.id,c.name,c.tag,u.username,u.first_name FROM clan_invites i JOIN clans c ON c.id=i.clan_id JOIN users u ON u.telegram_id=i.from_id WHERE i.to_id=? AND i.status='pending' ORDER BY i.created_at DESC",me).toArray().map(r=>({id:r.id,clanName:r.name,tag:r.tag,from:r.username||r.first_name||"Игрок"}));
        const clanOutgoingInvites = clanRow ? this.ctx.storage.sql.exec("SELECT to_id FROM clan_invites WHERE clan_id=? AND status='pending'",clanRow.id).toArray().map(r=>String(r.to_id)) : [];
        const battleInvites=this.ctx.storage.sql.exec("SELECT i.id,i.mode,i.created_at,u.telegram_id,u.username,u.first_name FROM battle_invites i JOIN users u ON u.telegram_id=i.from_id WHERE i.to_id=? AND i.status='pending' AND i.created_at>? ORDER BY i.created_at DESC LIMIT 20",me,now-120000).toArray().map(r=>({id:r.id,mode:r.mode,createdAt:r.created_at,from:userCard(r)}));
        const outgoingBattleInvites=this.ctx.storage.sql.exec("SELECT i.id,i.mode,i.status,i.created_at,u.telegram_id,u.username,u.first_name FROM battle_invites i JOIN users u ON u.telegram_id=i.to_id WHERE i.from_id=? AND i.status='pending' AND i.created_at>? ORDER BY i.created_at DESC LIMIT 20",me,now-120000).toArray().map(r=>({id:r.id,mode:r.mode,createdAt:r.created_at,to:userCard(r)}));
        const readyBattleInvites=this.ctx.storage.sql.exec("SELECT i.id,i.mode,i.from_id,i.to_id,i.created_at,u.telegram_id,u.username,u.first_name FROM battle_invites i JOIN users u ON u.telegram_id=CASE WHEN i.from_id=? THEN i.to_id ELSE i.from_id END WHERE (i.from_id=? OR i.to_id=?) AND i.status='accepted' AND i.created_at>? ORDER BY i.updated_at DESC LIMIT 10",me,me,me,now-300000).toArray().map(r=>({id:r.id,mode:r.mode,createdAt:r.created_at,peer:userCard(r)}));
        return Response.json({friends,incoming,outgoing,clan,clanInvites,clanOutgoingInvites,battleInvites,outgoingBattleInvites,readyBattleInvites});
      }
      if (path === "/social/friends/remove" && request.method === "POST") {
        const target = String(body.target || "").trim().slice(0,24);
        if (!/^[0-9]{1,24}$/.test(target) || target === me) return Response.json({ error:"Некорректный игрок" }, { status:400 });
        const result = this.ctx.storage.sql.exec("DELETE FROM friend_requests WHERE status='accepted' AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?))",me,target,target,me);
        if (result.rowsWritten !== 1) return Response.json({ error:"Игрок не найден в друзьях" }, { status:404 });
        return Response.json({ ok:true });
      }
      if (path === "/social/top" && request.method === "GET") {
        const boardParam = String(url.searchParams.get("board") || "mmr");
        const board = ["mmr", "character", "hours"].includes(boardParam) ? boardParam : "mmr";
        const rows = this.ctx.storage.sql.exec(
          "SELECT u.telegram_id,u.username,u.first_name,u.photo_url,u.presence_at,p.data_json," +
          "r.rating AS ledger_rating,r.wins AS ledger_wins,r.losses AS ledger_losses,r.matches AS ledger_matches " +
          "FROM users u LEFT JOIN profiles p ON p.telegram_id=u.telegram_id " +
          "LEFT JOIN ranked_ratings r ON r.user_id=u.telegram_id " +
          "ORDER BY u.created_at ASC LIMIT 5000"
        ).toArray();
        const players = rows.map((row) => {
          let profile = {};
          try { profile = JSON.parse(row.data_json || "{}"); } catch {}
          if (!profile || typeof profile !== "object" || Array.isArray(profile)) profile = {};
          const rawRating = row.ledger_rating !== null && row.ledger_rating !== undefined ? row.ledger_rating : profile.rating;
          const allTimeRating = Math.max(0, Math.min(100000, Math.floor(Number(rawRating) || 0)));
          const modeWins = profile.modeWins && typeof profile.modeWins === "object" ? profile.modeWins : {};
          const modeStats = profile.modeStats && typeof profile.modeStats === "object" ? profile.modeStats : {};
          const totalModeWins = Object.values(modeWins).reduce((s, v) => s + Math.max(0, Number(v) || 0), 0);
          const totalModeMatches = Object.values(modeStats).reduce((s, v) => s + Math.max(0, Number(v) || 0), 0);
          const clearedCount = profile.cleared && typeof profile.cleared === "object" ? Object.keys(profile.cleared).length : 0;
          const allTimeWins = row.ledger_wins !== null && row.ledger_wins !== undefined
            ? Math.max(Math.max(0, Number(row.ledger_wins) || 0), totalModeWins)
            : Math.max(Math.max(0, Number(profile.onlineWins) || 0), totalModeWins);
          const allTimeMatches = row.ledger_matches !== null && row.ledger_matches !== undefined
            ? Math.max(Math.max(0, Number(row.ledger_matches) || 0), totalModeMatches)
            : Math.max(Math.max(0, Number(profile.onlineMatches) || 0), totalModeMatches, clearedCount);
          const heroStats = profile.heroStats && typeof profile.heroStats === "object" ? profile.heroStats : {};
          // Best character across the whole roster (not the currently selected main).
          const bestHero = Object.entries(heroStats)
            .filter(([, hs]) => hs && typeof hs === "object")
            .sort((x, y) => (Number(y[1].mmr) || 0) - (Number(x[1].mmr) || 0) || (Number(y[1].wins) || 0) - (Number(x[1].wins) || 0) || (Number(y[1].matches) || 0) - (Number(x[1].matches) || 0) || String(x[0]).localeCompare(String(y[0])))[0];
          const characterId = bestHero ? bestHero[0] : "";
          const heroObj = bestHero ? bestHero[1] : null;
          const charWins = Math.max(0, Number(heroObj?.wins) || 0);
          const charMatches = Math.max(0, Number(heroObj?.matches) || 0);
          const charMmr = Math.max(0, Number(heroObj?.mmr) || 0);
          const seconds = Math.max(0, Math.floor(Number(profile.playSeconds) || 0));
          return {
            player: userCard(row),
            rating: allTimeRating,
            wins: allTimeWins,
            matches: allTimeMatches,
            charWins,
            charMatches,
            characterId,
            characterMmr: charMmr,
            seconds,
            playSeconds: seconds,
          };
        });
        const mmrBoard = players.slice()
          .sort((a, b) => b.rating - a.rating || b.wins - a.wins || b.matches - a.matches || a.player.id.localeCompare(b.player.id))
          .slice(0, 5000)
          .map((x, i) => ({ place: i + 1, player: x.player, rating: x.rating, wins: x.wins, matches: x.matches }));
        const charBoard = players.slice()
          .sort((a, b) => b.characterMmr - a.characterMmr || b.charWins - a.charWins || b.charMatches - a.charMatches || b.rating - a.rating || a.player.id.localeCompare(b.player.id))
          .slice(0, 5000)
          .map((x, i) => ({ place: i + 1, player: x.player, characterId: x.characterId, characterMmr: x.characterMmr, wins: x.charWins, matches: x.charMatches, rating: x.rating }));
        const hoursBoard = players.slice()
          .sort((a, b) => b.seconds - a.seconds || b.matches - a.matches || b.wins - a.wins || a.player.id.localeCompare(b.player.id))
          .slice(0, 5000)
          .map((x, i) => ({ place: i + 1, player: x.player, seconds: x.seconds, playSeconds: x.seconds, matches: x.matches, wins: x.wins, rating: x.rating }));
        const boards = { mmr: mmrBoard, character: charBoard, hours: hoursBoard };
        return Response.json({ ok: true, allTime: true, board, players: boards[board] || mmrBoard, boards, playerCount: players.length });
      }
      if (path === "/social/season-leaderboard" && request.method === "GET") {
        const seasonId=new Date(now).toISOString().slice(0,7);
        const startMonth=this.ctx.storage.sql.exec("SELECT value FROM app_meta WHERE key='season_start_month'").toArray()[0]?.value||seasonId;
        const [sy,sm]=String(startMonth).split("-").map(Number),cy=Number(seasonId.slice(0,4)),cm=Number(seasonId.slice(5,7));
        const seasonNumber=Math.max(1,(cy-sy)*12+(cm-sm)+1);
        const rows=this.ctx.storage.sql.exec("SELECT s.user_id,s.rating,s.wins,s.matches,u.username,u.first_name,u.photo_url FROM season_ratings s JOIN users u ON u.telegram_id=s.user_id WHERE s.season_id=? ORDER BY s.rating DESC,s.wins DESC,s.matches ASC,s.user_id ASC LIMIT 100",seasonId).toArray();
        return Response.json({seasonId,seasonNumber,players:rows.map((r,i)=>({place:i+1,id:r.user_id,username:r.username||"",firstName:r.first_name||"",photoUrl:r.photo_url||"",rating:Number(r.rating)||0,wins:Number(r.wins)||0,matches:Number(r.matches)||0}))});
      }
      if (path === "/social/leaderboard" && request.method === "GET") {
        const rows=this.ctx.storage.sql.exec(
          "SELECT u.telegram_id,u.username,u.first_name,u.photo_url,u.presence_at,p.data_json,r.rating AS ledger_rating,r.wins AS ledger_wins,r.matches AS ledger_matches FROM users u LEFT JOIN profiles p ON p.telegram_id=u.telegram_id LEFT JOIN ranked_ratings r ON r.user_id=u.telegram_id ORDER BY COALESCE(r.updated_at,p.updated_at,0) DESC LIMIT 5000"
        ).toArray();
        const players=rows.map(row=>{
          let profile={};try{profile=JSON.parse(row.data_json||"{}");}catch{}
          const rating=Number(row.ledger_rating??profile.rating);
          const wins=Number.isFinite(Number(row.ledger_wins))?Math.max(0,Number(row.ledger_wins)):Math.max(0,Number(profile.onlineWins)||0);
          const battles=Number.isFinite(Number(row.ledger_matches))?Math.max(0,Number(row.ledger_matches)):Math.max(0,Number(profile.onlineMatches)||0);
          return {player:userCard(row),rating:Number.isFinite(rating)?Math.max(0,Math.min(100000,Math.floor(rating))):0,wins,battles};
        }).filter(x=>x.battles>0||x.wins>0||x.rating>0).sort((a,b)=>b.rating-a.rating||b.wins-a.wins||a.player.id.localeCompare(b.player.id)).slice(0,100)
          .map((entry,index)=>({...entry,place:index+1}));
        return Response.json({players,updatedAt:now});
      }
      if (path === "/social/players/profile" && request.method === "POST") {
        const target=String(body.target||"").trim().slice(0,24);
        if(!/^[0-9]{1,24}$/.test(target))return Response.json({error:"Игрок не найден"},{status:404});
        const row=this.ctx.storage.sql.exec("SELECT u.telegram_id,u.username,u.first_name,u.photo_url,u.presence_at,p.data_json FROM users u LEFT JOIN profiles p ON p.telegram_id=u.telegram_id WHERE u.telegram_id=?",target).toArray()[0];
        if(!row)return Response.json({error:"Игрок не найден"},{status:404});
        if(target!==me&&!checkPrivacyAllow(me,target,getPrivacy(target).profileView))return Response.json({error:"Игрок скрыл свой профиль в настройках конфиденциальности"},{status:403});
        let profile={};try{profile=JSON.parse(row.data_json||"{}");}catch{}
        const ledger=this.ctx.storage.sql.exec("SELECT rating,wins,losses,matches FROM ranked_ratings WHERE user_id=?",target).toArray()[0];
        if(ledger)profile.rating=Number(ledger.rating)||0;
        const wins=profile.modeWins&&typeof profile.modeWins==="object"?profile.modeWins:{},stats=profile.modeStats&&typeof profile.modeStats==="object"?profile.modeStats:{};
        const totalWins=Object.values(wins).reduce((a,v)=>a+(Number(v)||0),0),battles=Object.values(stats).reduce((a,v)=>a+(Number(v)||0),0);
        const clanRow=this.ctx.storage.sql.exec("SELECT c.name,c.tag FROM clan_members m JOIN clans c ON c.id=m.clan_id WHERE m.telegram_id=?",target).toArray()[0]||null;
        return Response.json({player:userCard(row),profile:{modeWins:wins,modeStats:stats,heroStats:profile.heroStats||{},unlockedTitles:Array.isArray(profile.unlockedTitles)?profile.unlockedTitles:[],activeTitle:profile.activeTitle||"",achievementClaimed:profile.achievementClaimed||{},playSeconds:Number(profile.playSeconds)||0,bestWinStreak:Number(profile.bestWinStreak)||0,matchHistory:Array.isArray(profile.matchHistory)?profile.matchHistory.slice(0,10):[],onlineMatches:Number(profile.onlineMatches)||battles,onlineWins:Number(profile.onlineWins)||totalWins,onlineLosses:Number(profile.onlineLosses)||Math.max(0,battles-totalWins)},clan:clanRow,rating:Number.isFinite(Number(profile.rating))?Math.max(0,Number(profile.rating)):0,wins:totalWins,losses:Math.max(0,battles-totalWins),battles,tournamentPoints:Number(profile.tournamentPoints)||0});
      }
      if (path === "/social/friends/profile" && request.method === "POST") {
        const target = String(body.target || "").trim().slice(0,24);
        const friend = this.ctx.storage.sql.exec("SELECT u.telegram_id,u.username,u.first_name,u.photo_url,u.presence_at,p.data_json FROM users u JOIN friend_requests f ON ((f.from_id=? AND f.to_id=u.telegram_id) OR (f.to_id=? AND f.from_id=u.telegram_id)) LEFT JOIN profiles p ON p.telegram_id=u.telegram_id WHERE u.telegram_id=? AND f.status='accepted' LIMIT 1",me,me,target).toArray()[0];
        if (!friend) return Response.json({ error:"Друг не найден" }, { status:404 });
        let profile = {};
        try { profile = JSON.parse(friend.data_json || "{}"); } catch {}
        const modeWins = profile.modeWins && typeof profile.modeWins === "object" ? profile.modeWins : {};
        const modeStats = profile.modeStats && typeof profile.modeStats === "object" ? profile.modeStats : {};
        return Response.json({ player:userCard(friend), rating:Number.isFinite(Number(profile.rating))?Math.max(0,Number(profile.rating)):0, wins:Object.values(modeWins).reduce((a,v)=>a+(Number(v)||0),0), battles:Object.values(modeStats).reduce((a,v)=>a+(Number(v)||0),0), tournamentPoints:Number(profile.tournamentPoints)||0 });
      }
      if (path === "/social/friends/request" && request.method === "POST") {
        const target = String(body.target || "").trim().replace(/^@/,"").slice(0,64);
        if (!target) return Response.json({error:"Укажи Telegram ID или @username"}, {status:400});
        const targetUser = this.ctx.storage.sql.exec("SELECT telegram_id FROM users WHERE telegram_id=? OR lower(username)=lower(?) LIMIT 1",target,target).toArray()[0];
        if (!targetUser) return Response.json({error:"Игрок не найден. Он должен хотя бы раз открыть игру."},{status:404});
        if (targetUser.telegram_id === me) return Response.json({error:"Нельзя добавить самого себя"},{status:400});
        if (!checkPrivacyAllow(me, targetUser.telegram_id, getPrivacy(targetUser.telegram_id).friendRequests)) return Response.json({error:"Игрок закрыл приём заявок в друзья в настройках конфиденциальности"},{status:403});
        let existing=this.ctx.storage.sql.exec("SELECT id,status FROM friend_requests WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?)",me,targetUser.telegram_id,targetUser.telegram_id,me).toArray()[0];
        if(existing&&existing.status==="declined"){this.ctx.storage.sql.exec("DELETE FROM friend_requests WHERE id=?",existing.id);existing=undefined;}
        if(existing){if(existing.status==="accepted")return Response.json({error:"Вы уже друзья"},{status:409});return Response.json({error:"Заявка уже существует"},{status:409});}
        this.ctx.storage.sql.exec("INSERT INTO friend_requests (id,from_id,to_id,status,created_at,updated_at) VALUES (?,?,?,'pending',?,?)",crypto.randomUUID(),me,targetUser.telegram_id,now,now);
        return Response.json({ok:true});
      }
      if (path === "/social/battle-invites" && request.method === "POST") {
        const target=String(body.target||body.friendId||"").trim().slice(0,80);
        const mode=String(body.mode||"ranked_duel");
        if(!/^[0-9]{1,24}$/.test(target)||!["ranked_duel","boss_coop"].includes(mode))return Response.json({error:"Некорректный игрок или режим"},{status:400});
        if(target===me)return Response.json({error:"Нельзя пригласить самого себя"},{status:400});
        if(!checkPrivacyAllow(me,target,getPrivacy(target).battleInvites))return Response.json({error:"Игрок ограничил вызовы на бой в настройках конфиденциальности"},{status:403});
        const recent=this.ctx.storage.sql.exec("SELECT id FROM battle_invites WHERE from_id=? AND to_id=? AND status='pending' AND created_at>?",me,target,now-120000).toArray()[0];
        if(recent)return Response.json({error:"Приглашение уже ожидает ответа"},{status:409});
        const id=crypto.randomUUID();
        this.ctx.storage.sql.exec("INSERT INTO battle_invites (id,from_id,to_id,mode,status,created_at,updated_at) VALUES (?,?,?,?,'pending',?,?)",id,me,target,mode,now,now);
        return Response.json({ok:true,inviteId:id,expiresAt:now+120000});
      }
      if (path === "/social/battle-invites/respond" && request.method === "POST") {
        const id=String(body.inviteId||"").slice(0,64),accept=body.accept===true;
        const invite=this.ctx.storage.sql.exec("SELECT id,from_id,mode,created_at FROM battle_invites WHERE id=? AND to_id=? AND status='pending'",id,me).toArray()[0];
        if(!invite)return Response.json({error:"Приглашение уже недействительно"},{status:404});
        if(invite.created_at<now-120000){this.ctx.storage.sql.exec("UPDATE battle_invites SET status='expired',updated_at=? WHERE id=?",now,id);return Response.json({error:"Время приглашения истекло"},{status:410});}
        this.ctx.storage.sql.exec("UPDATE battle_invites SET status=?,updated_at=? WHERE id=? AND to_id=? AND status='pending'",accept?"accepted":"declined",now,id,me);
        return Response.json({ok:true,accepted:accept,mode:invite.mode,fromId:invite.from_id,inviteId:id});
      }
      if (path === "/social/battle-invites/ticket" && request.method === "POST") {
        const id=String(body.inviteId||"").slice(0,64);
        const invite=this.ctx.storage.sql.exec("SELECT id,from_id,to_id,mode,created_at,status FROM battle_invites WHERE id=? AND (from_id=? OR to_id=?)",id,me,me).toArray()[0];
        if(!invite||invite.status!=="accepted"||invite.mode!=="ranked_duel"||invite.created_at<now-300000) return Response.json({error:"Принятое приглашение не найдено или истекло"},{status:404});
        const peerId=invite.from_id===me?invite.to_id:invite.from_id;
        const raw=new Uint8Array(32);crypto.getRandomValues(raw);
        const ticket=btoa(String.fromCharCode(...raw)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"");
        const hashBytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(ticket)));
        const tokenHash=[...hashBytes].map(v=>v.toString(16).padStart(2,"0")).join("");
        this.ctx.storage.sql.exec("DELETE FROM match_tickets WHERE invite_id=? AND user_id=?",id,me);
        this.ctx.storage.sql.exec("INSERT INTO match_tickets (token_hash,invite_id,user_id,peer_id,mode,expires_at,consumed_at) VALUES (?,?,?,?,?,?,0)",tokenHash,id,me,peerId,invite.mode,now+90000);
        return Response.json({ok:true,ticket,mode:invite.mode,expiresAt:now+90000});
      }
      if (path === "/social/friends/respond" && request.method === "POST") {
        const id=String(body.requestId||"").slice(0,64), accept=body.accept===true;
        const result=this.ctx.storage.sql.exec("UPDATE friend_requests SET status=?,updated_at=? WHERE id=? AND to_id=? AND status='pending'",accept?"accepted":"declined",now,id,me);
        return Response.json({ok:result.rowsWritten===1});
      }
      if (path === "/social/clans" && request.method === "GET") {
        const q=String(url.searchParams.get("q")||"").trim().slice(0,40).toLowerCase();
        const rows=this.ctx.storage.sql.exec("SELECT c.id,c.name,c.tag,c.owner_id,c.description,c.avatar_url,c.visibility,c.rating,COALESCE(c.member_limit,50) AS member_limit,COUNT(m.telegram_id) AS members FROM clans c LEFT JOIN clan_members m ON m.clan_id=c.id GROUP BY c.id ORDER BY members DESC,c.created_at ASC LIMIT 100").toArray();
        let clans=rows.map(r=>{const ratings=this.ctx.storage.sql.exec("SELECT p.data_json FROM clan_members m LEFT JOIN profiles p ON p.telegram_id=m.telegram_id WHERE m.clan_id=?",r.id).toArray();const rating=ratings.reduce((sum,x)=>{let n=0;try{const v=Number(JSON.parse(x.data_json||"{}").rating);n=Number.isFinite(v)?Math.max(0,v):0;}catch{}return sum+n;},0);return {id:r.id,name:r.name,tag:r.tag,description:r.description,avatarUrl:r.avatar_url,visibility:r.visibility,rating:Math.round(rating),members:Number(r.members)||0,memberLimit:Math.max(CLAN_BASE_MEMBER_LIMIT,Number(r.member_limit)||CLAN_BASE_MEMBER_LIMIT),ownerId:r.owner_id};});
        clans.sort((a,b)=>b.rating-a.rating||b.members-a.members);
        clans.forEach((c, idx) => { c.place = idx + 1; });
        if(q) clans=clans.filter(c=>String(c.name||"").toLowerCase().includes(q)||String(c.tag||"").toLowerCase().includes(q)||String(c.description||"").toLowerCase().includes(q));
        return Response.json({clans:clans.slice(0,50)});
      }
      if (path === "/social/clans/detail" && request.method === "GET") {
        const id=String(url.searchParams.get("clanId")||"").slice(0,64);
        if(!id)return Response.json({error:"Не указан клан"},{status:400});
        const row=this.ctx.storage.sql.exec("SELECT c.id,c.name,c.tag,c.owner_id,c.description,c.avatar_url,c.visibility,c.custom_roles,COALESCE(c.member_limit,50) AS member_limit,(SELECT COUNT(*) FROM clan_members cm WHERE cm.clan_id=c.id) AS members FROM clans c WHERE c.id=?",id).toArray()[0];
        if(!row)return Response.json({error:"Клан не найден"},{status:404});
        let customRoles=[];try{const a=JSON.parse(row.custom_roles||"[]");if(Array.isArray(a))customRoles=a.slice(0,12);}catch{}
        const ratings=this.ctx.storage.sql.exec("SELECT p.data_json FROM clan_members m LEFT JOIN profiles p ON p.telegram_id=m.telegram_id WHERE m.clan_id=?",id).toArray();
        const rating=Math.round(ratings.reduce((sum,x)=>{let n=0;try{const v=Number(JSON.parse(x.data_json||"{}").rating);n=Number.isFinite(v)?Math.max(0,v):0;}catch{}return sum+n;},0));
        const members=this.ctx.storage.sql.exec("SELECT u.telegram_id,u.username,u.first_name,u.photo_url,u.presence_at,m.role,m.joined_at,p.data_json FROM clan_members m JOIN users u ON u.telegram_id=m.telegram_id LEFT JOIN profiles p ON p.telegram_id=m.telegram_id WHERE m.clan_id=? ORDER BY CASE m.role WHEN 'leader' THEN 0 WHEN 'coleader' THEN 1 WHEN 'commander' THEN 2 WHEN 'veteran' THEN 3 WHEN 'member' THEN 5 WHEN 'recruit' THEN 6 ELSE 4 END,m.joined_at",id).toArray().map(r=>({...userCard(r),role:r.role,joinedAt:r.joined_at}));
        const own=this.ctx.storage.sql.exec("SELECT clan_id FROM clan_members WHERE telegram_id=?",me).toArray()[0]||null;
        const pending=this.ctx.storage.sql.exec("SELECT id FROM clan_join_requests WHERE clan_id=? AND user_id=? AND status='pending'",id,me).toArray().length>0;
        const memberLimit=Math.max(CLAN_BASE_MEMBER_LIMIT,Number(row.member_limit)||CLAN_BASE_MEMBER_LIMIT);
        return Response.json({clan:{id:row.id,name:row.name,tag:row.tag,ownerId:row.owner_id,description:row.description,avatarUrl:row.avatar_url,visibility:row.visibility,rating,members:Number(row.members)||0,memberLimit,customRoles},members,isMember:own?.clan_id===id,currentClanId:own?.clan_id||"",requestPending:pending});
      }
      if (path === "/social/clans/members" && request.method === "GET") {
        const membership=this.ctx.storage.sql.exec("SELECT clan_id FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership)return Response.json({error:"Ты не состоишь в клане"},{status:404});
        const members=this.ctx.storage.sql.exec("SELECT u.telegram_id,u.username,u.first_name,u.photo_url,u.presence_at,m.role,m.joined_at,p.data_json FROM clan_members m JOIN users u ON u.telegram_id=m.telegram_id LEFT JOIN profiles p ON p.telegram_id=m.telegram_id WHERE m.clan_id=? ORDER BY CASE m.role WHEN 'leader' THEN 0 WHEN 'coleader' THEN 1 WHEN 'commander' THEN 2 WHEN 'veteran' THEN 3 WHEN 'member' THEN 5 WHEN 'recruit' THEN 6 ELSE 4 END,m.joined_at",membership.clan_id).toArray().map(r=>({...userCard(r),role:r.role,joinedAt:r.joined_at}));
        return Response.json({members});
      }
      if (path === "/social/clans/requests" && request.method === "GET") {
        const membership=this.ctx.storage.sql.exec("SELECT clan_id,role FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership||!["leader","coleader","commander"].includes(membership.role))return Response.json({error:"Недостаточно прав"},{status:403});
        const requests=this.ctx.storage.sql.exec("SELECT r.id,r.created_at,u.telegram_id,u.username,u.first_name,u.photo_url,u.presence_at,p.data_json FROM clan_join_requests r JOIN users u ON u.telegram_id=r.user_id LEFT JOIN profiles p ON p.telegram_id=r.user_id WHERE r.clan_id=? AND r.status='pending' ORDER BY r.created_at",membership.clan_id).toArray().map(r=>({id:r.id,createdAt:r.created_at,user:userCard(r)}));
        return Response.json({requests});
      }
      if (path === "/social/clans/create" && request.method === "POST") {
        const name=String(body.name||"").trim().slice(0,24),tag=String(body.tag||"").trim().toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,5);
        const description=String(body.description||"").trim().slice(0,240),avatarUrl=String(body.avatarUrl||"").trim().slice(0,400000),visibility=body.visibility==="closed"?"closed":"open";
        if(name.length<3||tag.length<2)return Response.json({error:"Название: 3–24 символа, тег: 2–5 латинских букв/цифр"},{status:400});
        if(avatarUrl&&!(/^https:\/\//i.test(avatarUrl)||/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatarUrl)))return Response.json({error:"Нужен HTTPS-адрес или изображение PNG/JPEG/WebP"},{status:400});
        const member=this.ctx.storage.sql.exec("SELECT clan_id FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(member)return Response.json({error:"Сначала покинь текущий клан"},{status:409});
        const id=crypto.randomUUID();
        try{this.ctx.storage.sql.exec("INSERT INTO clans (id,name,tag,owner_id,created_at,description,avatar_url,visibility,rating) VALUES (?,?,?,?,?,?,?,?,0)",id,name,tag,me,now,description,avatarUrl,visibility);this.ctx.storage.sql.exec("INSERT INTO clan_members (clan_id,telegram_id,role,joined_at) VALUES (?,?,'leader',?)",id,me,now);this.ctx.storage.sql.exec("DELETE FROM clan_join_requests WHERE user_id=?",me);this.ctx.storage.sql.exec("DELETE FROM clan_invites WHERE to_id=?",me);}
        catch{return Response.json({error:"Тег уже занят или не удалось создать клан"},{status:409});}
        return Response.json({ok:true,clan:{id,name,tag,description,avatarUrl,visibility,ownerId:me,role:"leader",members:1,memberLimit:CLAN_BASE_MEMBER_LIMIT}});
      }
      if (path === "/social/clans/expand" && request.method === "POST") {
        const res = expandClanCapacity(this.ctx.storage, {
          telegramId: me,
          packId: body?.packId,
          now,
        });
        return Response.json(res, { status: res.status || (res.ok ? 200 : 400) });
      }
      if (path === "/social/clans/join" && request.method === "POST") {
        const id=String(body.clanId||"").slice(0,64),member=this.ctx.storage.sql.exec("SELECT clan_id FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(member)return Response.json({error:"Ты уже состоишь в клане"},{status:409});
        const clan=this.ctx.storage.sql.exec("SELECT id,visibility,COALESCE(member_limit,50) AS member_limit FROM clans WHERE id=?",id).toArray()[0];
        if(!clan)return Response.json({error:"Клан не найден"},{status:404});
        const memberLimit=Math.max(CLAN_BASE_MEMBER_LIMIT,Number(clan.member_limit)||CLAN_BASE_MEMBER_LIMIT);
        const size=this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM clan_members WHERE clan_id=?",id).toArray()[0]?.n||0;
        if(size>=memberLimit)return Response.json({error:"В клане уже " + memberLimit + " участников"},{status:409});
        if(clan.visibility==="closed"){
          this.ctx.storage.sql.exec("DELETE FROM clan_join_requests WHERE clan_id=? AND user_id=? AND status<>'pending'",id,me);
          try{this.ctx.storage.sql.exec("INSERT INTO clan_join_requests (id,clan_id,user_id,status,created_at) VALUES (?,?,?,'pending',?)",crypto.randomUUID(),id,me,now);}
          catch{return Response.json({error:"Заявка уже отправлена"},{status:409});}
          return Response.json({ok:true,requested:true,pending:true,message:"Заявка отправлена руководству клана"});
        }
        this.ctx.storage.sql.exec("INSERT INTO clan_members (clan_id,telegram_id,role,joined_at) VALUES (?,?,'member',?)",id,me,now);
        this.ctx.storage.sql.exec("DELETE FROM clan_join_requests WHERE user_id=?",me);
        this.ctx.storage.sql.exec("DELETE FROM clan_invites WHERE to_id=?",me);
        return Response.json({ok:true,joined:true});
      }
      if (path === "/social/clans/settings" && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT clan_id,role FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership||!["leader","coleader"].includes(membership.role))return Response.json({error:"Недостаточно прав"},{status:403});
        const name=String(body.name||"").trim().slice(0,24),tag=String(body.tag||"").trim().toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,5);
        const description=String(body.description||"").trim().slice(0,240),avatarUrl=String(body.avatarUrl||"").trim().slice(0,400000),visibility=body.visibility==="closed"?"closed":"open";
        if(name.length<3||tag.length<2)return Response.json({error:"Проверь название и тег клана"},{status:400});
        if(avatarUrl&&!(/^https:\/\//i.test(avatarUrl)||/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatarUrl)))return Response.json({error:"Нужен HTTPS-адрес или изображение PNG/JPEG/WebP"},{status:400});
        let customRolesJson=null;
        if(Array.isArray(body.customRoles)){
          const cleanRoles=body.customRoles.filter(r=>r&&typeof r==="object").map(r=>({
            id:String(r.id||"").replace(/[^a-zA-Z0-9_-]/g,"").slice(0,24)||("cr_"+Math.random().toString(36).slice(2,8)),
            name:String(r.name||"").trim().slice(0,20),
            color:String(r.color||"violet").replace(/[^a-z]/g,"").slice(0,16)||"violet"
          })).filter(r=>r.name.length>=2).slice(0,8);
          customRolesJson=JSON.stringify(cleanRoles);
        }
        try{
          if(customRolesJson!==null)this.ctx.storage.sql.exec("UPDATE clans SET name=?,tag=?,description=?,avatar_url=?,visibility=?,custom_roles=? WHERE id=?",name,tag,description,avatarUrl,visibility,customRolesJson,membership.clan_id);
          else this.ctx.storage.sql.exec("UPDATE clans SET name=?,tag=?,description=?,avatar_url=?,visibility=? WHERE id=?",name,tag,description,avatarUrl,visibility,membership.clan_id);
        }
        catch{return Response.json({error:"Тег уже занят"},{status:409});}
        return Response.json({ok:true});
      }
      if (path === "/social/clans/custom-roles" && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT clan_id,role FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership||!["leader","coleader"].includes(membership.role))return Response.json({error:"Управлять ролями могут только лидер и со-лидер"},{status:403});
        const rawList=Array.isArray(body.customRoles)?body.customRoles:[];
        const cleanRoles=rawList.filter(r=>r&&typeof r==="object").map(r=>({
          id:String(r.id||"").replace(/[^a-zA-Z0-9_-]/g,"").slice(0,24)||("cr_"+Math.random().toString(36).slice(2,8)),
          name:String(r.name||"").trim().slice(0,20),
          color:String(r.color||"violet").replace(/[^a-z]/g,"").slice(0,16)||"violet"
        })).filter(r=>r.name.length>=2).slice(0,8);
        const validIds=new Set(["leader","coleader","commander","veteran","member","recruit",...cleanRoles.map(r=>r.id)]);
        this.ctx.storage.sql.exec("UPDATE clans SET custom_roles=? WHERE id=?",JSON.stringify(cleanRoles),membership.clan_id);
        const members=this.ctx.storage.sql.exec("SELECT telegram_id,role FROM clan_members WHERE clan_id=?",membership.clan_id).toArray();
        for(const m of members){
          if(!validIds.has(m.role))this.ctx.storage.sql.exec("UPDATE clan_members SET role='member' WHERE clan_id=? AND telegram_id=?",membership.clan_id,m.telegram_id);
        }
        return Response.json({ok:true,customRoles:cleanRoles});
      }
      if (path === "/social/clans/role" && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT clan_id,role FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership||!["leader","coleader"].includes(membership.role))return Response.json({error:"Назначать должности могут только лидер и со-лидер"},{status:403});
        const target=String(body.target||body.memberId||"").slice(0,24),role=String(body.role||"");
        const clanRow=this.ctx.storage.sql.exec("SELECT custom_roles FROM clans WHERE id=?",membership.clan_id).toArray()[0];
        let customRoles=[];try{const a=JSON.parse(clanRow?.custom_roles||"[]");if(Array.isArray(a))customRoles=a;}catch{}
        const builtIn=["leader","coleader","commander","veteran","member","recruit"];
        const allowedRoles=new Set([...builtIn,...customRoles.map(r=>String(r.id))]);
        if(!allowedRoles.has(role)||target===me)return Response.json({error:"Некорректная должность"},{status:400});
        if(membership.role==="coleader"&&(role==="leader"||role==="coleader"))return Response.json({error:"Со-лидер может назначать только офицеров, ветеранов, бойцов и кастомные роли"},{status:403});
        if(role==="leader"){
          const tRow=this.ctx.storage.sql.exec("SELECT telegram_id FROM clan_members WHERE clan_id=? AND telegram_id=?",membership.clan_id,target).toArray()[0];
          if(!tRow)return Response.json({error:"Участник не найден"},{status:404});
          this.ctx.storage.sql.exec("UPDATE clan_members SET role='coleader' WHERE clan_id=? AND telegram_id=?",membership.clan_id,me);
          this.ctx.storage.sql.exec("UPDATE clan_members SET role='leader' WHERE clan_id=? AND telegram_id=?",membership.clan_id,target);
          this.ctx.storage.sql.exec("UPDATE clans SET owner_id=? WHERE id=?",target,membership.clan_id);
          return Response.json({ok:true,transferred:true});
        }
        const tRow=this.ctx.storage.sql.exec("SELECT role FROM clan_members WHERE clan_id=? AND telegram_id=?",membership.clan_id,target).toArray()[0];
        if(!tRow||tRow.role==="leader"||(membership.role==="coleader"&&tRow.role==="coleader"))return Response.json({error:"Нельзя изменить должность этого участника"},{status:403});
        this.ctx.storage.sql.exec("UPDATE clan_members SET role=? WHERE clan_id=? AND telegram_id=?",role,membership.clan_id,target);
        return Response.json({ok:true});
      }
      if (path === "/social/clans/kick" && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT clan_id,role FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership||!["leader","coleader","commander"].includes(membership.role))return Response.json({error:"Недостаточно прав"},{status:403});
        const target=String(body.target||body.memberId||"").slice(0,24),targetRow=this.ctx.storage.sql.exec("SELECT role FROM clan_members WHERE clan_id=? AND telegram_id=?",membership.clan_id,target).toArray()[0];
        if(!targetRow||target===me||targetRow.role==="leader"||(membership.role==="coleader"&&targetRow.role==="coleader")||(membership.role==="commander"&&["coleader","commander"].includes(targetRow.role)))return Response.json({error:"Нельзя исключить этого участника"},{status:403});
        this.ctx.storage.sql.exec("DELETE FROM clan_members WHERE clan_id=? AND telegram_id=?",membership.clan_id,target);
        return Response.json({ok:true});
      }
      if ((path === "/social/clans/requests/respond" || path === "/social/clans/request-respond") && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT clan_id,role FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership||!["leader","coleader","commander"].includes(membership.role))return Response.json({error:"Недостаточно прав"},{status:403});
        const id=String(body.requestId||"").slice(0,64),accept=body.accept===true;
        const req=this.ctx.storage.sql.exec("SELECT user_id FROM clan_join_requests WHERE id=? AND clan_id=? AND status='pending'",id,membership.clan_id).toArray()[0];
        if(!req)return Response.json({error:"Заявка не найдена"},{status:404});
        if(accept){
          if(this.ctx.storage.sql.exec("SELECT telegram_id FROM clan_members WHERE telegram_id=?",req.user_id).toArray().length)return Response.json({error:"Игрок уже состоит в клане"},{status:409});
          const size=this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM clan_members WHERE clan_id=?",membership.clan_id).toArray()[0]?.n||0;
          const clanCap=this.ctx.storage.sql.exec("SELECT COALESCE(member_limit,50) AS member_limit FROM clans WHERE id=?",membership.clan_id).toArray()[0];
          const memberLimit=Math.max(CLAN_BASE_MEMBER_LIMIT,Number(clanCap?.member_limit)||CLAN_BASE_MEMBER_LIMIT);
          if(size>=memberLimit)return Response.json({error:"В клане уже " + memberLimit + " участников"},{status:409});
          this.ctx.storage.sql.exec("INSERT INTO clan_members (clan_id,telegram_id,role,joined_at) VALUES (?,?,'recruit',?)",membership.clan_id,req.user_id,now);
          this.ctx.storage.sql.exec("DELETE FROM clan_join_requests WHERE user_id=? AND id<>?",req.user_id,id);
          this.ctx.storage.sql.exec("DELETE FROM clan_invites WHERE to_id=?",req.user_id);
        }
        this.ctx.storage.sql.exec("UPDATE clan_join_requests SET status=? WHERE id=? AND clan_id=?",accept?"accepted":"declined",id,membership.clan_id);
        return Response.json({ok:true});
      }
      if (path === "/social/clans/leave" && request.method === "POST") {
        const membership=this.ctx.storage.sql.exec("SELECT clan_id,role FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership)return Response.json({error:"Ты не состоишь в клане"},{status:404});
        if(membership.role==="leader"){
          const next=this.ctx.storage.sql.exec("SELECT telegram_id FROM clan_members WHERE clan_id=? AND telegram_id<>? ORDER BY CASE role WHEN 'coleader' THEN 0 WHEN 'commander' THEN 1 WHEN 'veteran' THEN 2 ELSE 3 END,joined_at LIMIT 1",membership.clan_id,me).toArray()[0];
          if(next){this.ctx.storage.sql.exec("UPDATE clan_members SET role='leader' WHERE clan_id=? AND telegram_id=?",membership.clan_id,next.telegram_id);this.ctx.storage.sql.exec("UPDATE clans SET owner_id=? WHERE id=?",next.telegram_id,membership.clan_id);}
          else{this.ctx.storage.sql.exec("DELETE FROM clans WHERE id=?",membership.clan_id);this.ctx.storage.sql.exec("DELETE FROM clan_invites WHERE clan_id=?",membership.clan_id);this.ctx.storage.sql.exec("DELETE FROM clan_join_requests WHERE clan_id=?",membership.clan_id);}
        }
        this.ctx.storage.sql.exec("DELETE FROM clan_members WHERE clan_id=? AND telegram_id=?",membership.clan_id,me);
        return Response.json({ok:true});
      }
      if (path === "/social/clans/invite" && request.method === "POST") {
        const target=String(body.target||"").trim().replace(/^@/,"").slice(0,64);
        if(!target)return Response.json({error:"Укажи @username или Telegram ID игрока"},{status:400});
        const membership=this.ctx.storage.sql.exec("SELECT clan_id,role FROM clan_members WHERE telegram_id=?",me).toArray()[0];
        if(!membership||!["leader","coleader","commander"].includes(membership.role))return Response.json({error:"Приглашать могут лидер и офицеры"},{status:403});
        const targetUser=this.ctx.storage.sql.exec("SELECT telegram_id FROM users WHERE telegram_id=? OR lower(username)=lower(?) LIMIT 1",target,target).toArray()[0];
        if(!targetUser)return Response.json({error:"Игрок не найден"},{status:404});
        if(String(targetUser.telegram_id)===String(me))return Response.json({error:"Нельзя отправить приглашение самому себе"},{status:400});
        if(!checkPrivacyAllow(me,targetUser.telegram_id,getPrivacy(targetUser.telegram_id).clanInvites))return Response.json({error:"Игрок ограничил приглашения в кланы в настройках конфиденциальности"},{status:403});
        if(this.ctx.storage.sql.exec("SELECT telegram_id FROM clan_members WHERE telegram_id=?",targetUser.telegram_id).toArray().length)return Response.json({error:"Игрок уже состоит в альянсе"},{status:409});
        this.ctx.storage.sql.exec("DELETE FROM clan_invites WHERE clan_id=? AND to_id=? AND status<>'pending'",membership.clan_id,targetUser.telegram_id);
        try{this.ctx.storage.sql.exec("INSERT INTO clan_invites (id,clan_id,from_id,to_id,status,created_at) VALUES (?,?,?,?,'pending',?)",crypto.randomUUID(),membership.clan_id,me,targetUser.telegram_id,now);}
        catch{return Response.json({error:"Приглашение этому игроку уже отправлено"},{status:409});}
        return Response.json({ok:true,invitedId:String(targetUser.telegram_id)});
      }
      if ((path === "/social/clans/invite/respond" || path === "/social/clans/respond") && request.method === "POST") {
        const id=String(body.inviteId||"").slice(0,64),accept=body.accept===true;
        const invite=this.ctx.storage.sql.exec("SELECT clan_id FROM clan_invites WHERE id=? AND to_id=? AND status='pending'",id,me).toArray()[0];
        if(!invite)return Response.json({error:"Приглашение не найдено"},{status:404});
        if(accept){
          const member=this.ctx.storage.sql.exec("SELECT telegram_id FROM clan_members WHERE telegram_id=?",me).toArray()[0];
          if(member)return Response.json({error:"Ты уже состоишь в клане"},{status:409});
          const size=this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM clan_members WHERE clan_id=?",invite.clan_id).toArray()[0]?.n||0;
          const clanCap=this.ctx.storage.sql.exec("SELECT COALESCE(member_limit,50) AS member_limit FROM clans WHERE id=?",invite.clan_id).toArray()[0];
          const memberLimit=Math.max(CLAN_BASE_MEMBER_LIMIT,Number(clanCap?.member_limit)||CLAN_BASE_MEMBER_LIMIT);
          if(size>=memberLimit)return Response.json({error:"В клане уже " + memberLimit + " участников"},{status:409});
          this.ctx.storage.sql.exec("INSERT INTO clan_members (clan_id,telegram_id,role,joined_at) VALUES (?,?,'member',?)",invite.clan_id,me,now);
          this.ctx.storage.sql.exec("DELETE FROM clan_join_requests WHERE user_id=?",me);
          this.ctx.storage.sql.exec("DELETE FROM clan_invites WHERE to_id=? AND id<>?",me,id);
        }
        this.ctx.storage.sql.exec("UPDATE clan_invites SET status=? WHERE id=? AND to_id=?",accept?"accepted":"declined",id,me);
        return Response.json({ok:true});
      }
      return Response.json({error:"Not found"},{status:404});
    }
    const auth = request.headers.get("authorization") || "";
    const token = auth.replace(/^Bearer\s+/i, "");
    if (!token || token.length > 256) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const tokenHash = [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, "0")).join("");
    const session = this.ctx.storage.sql.exec("SELECT telegram_id FROM sessions WHERE token_hash = ? AND expires_at > ?", tokenHash, Date.now()).toArray()[0];
    if (!session) return Response.json({ error: "Session expired" }, { status: 401 });
    this.grantSeasonReward(session.telegram_id,Date.now());
    if (url.pathname === "/meteors/order" && request.method === "POST") {
      if (!meteorPaymentsEnabled(this.env)) {
        return Response.json({ error: "Пополнение временно недоступно", code: "payments_disabled" }, { status: 503 });
      }
      const body = await request.json().catch(() => ({}));
      const pack = findMeteorPack(body?.packId);
      if (!pack) return Response.json({ error: "Unknown Meteor pack" }, { status: 400 });
      const order = createMeteorOrder(this.ctx.storage, { telegramId: session.telegram_id, pack });
      return Response.json({ ok: true, order });
    }
    if (url.pathname === "/meteors" && request.method === "GET") {
      const now = Date.now();
      const snapshot = readMeteorWalletSnapshot(this.ctx.storage, session.telegram_id, now);
      const subscriptions = readMeteorSubscriptionsSnapshot(this.ctx.storage, session.telegram_id, now);
      return Response.json({
        ok: true,
        ...snapshot,
        packs: METEOR_PACKS,
        subscriptions,
        subscriptionPlans: Object.values(METEOR_SUBSCRIPTION_PLANS),
        clanCapacityPacks: Object.values(CLAN_CAPACITY_PACKS),
        paymentsEnabled: meteorPaymentsEnabled(this.env),
      });
    }
    if (url.pathname === "/meteors/subscriptions/buy" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const now = Date.now();
      const result = buyMeteorSubscription(this.ctx.storage, {
        telegramId: session.telegram_id,
        planId: body?.planId,
        now,
        recordEconomy: (kind, currency, amount, after, details) =>
          this.recordEconomyTransaction(session.telegram_id, kind, currency, amount, after, details, now),
      });
      return Response.json(result, { status: result.status || (result.ok ? 200 : 400) });
    }
    if (url.pathname === "/meteors/subscriptions/claim" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const now = Date.now();
      const result = claimMeteorSubscriptionDaily(this.ctx.storage, {
        telegramId: session.telegram_id,
        planId: body?.planId || "",
        now,
        recordEconomy: (kind, currency, amount, after, details) =>
          this.recordEconomyTransaction(session.telegram_id, kind, currency, amount, after, details, now),
      });
      return Response.json(result, { status: result.status || (result.ok ? 200 : 400) });
    }
    if (url.pathname === "/me" && request.method === "GET") {
      const user = this.ctx.storage.sql.exec("SELECT telegram_id, username, first_name, last_name, photo_url, created_at, updated_at FROM users WHERE telegram_id = ?", session.telegram_id).toArray()[0];
      return Response.json({ user: user ? { id: user.telegram_id, username: user.username, firstName: user.first_name, lastName: user.last_name, photoUrl: user.photo_url, createdAt: user.created_at, updatedAt: user.updated_at } : null });
    }
    if (url.pathname === "/profile/promo/redeem" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const lookup = getPromoDefinition(body?.code, Date.now());
      if (!lookup.ok) {
        const messages = { invalid_code: "Проверь формат промокода", not_found: "Промокод не найден", expired: "Срок действия промокода истёк", invalid_definition: "Промокод временно недоступен" };
        return Response.json({ error: messages[lookup.reason] || "Промокод недоступен", code: lookup.reason }, { status: lookup.reason === "not_found" ? 404 : 400 });
      }
      const { code, definition } = lookup;
      if (definition.allowedTelegramUsernames !== undefined) {
        const account = this.ctx.storage.sql.exec("SELECT username FROM users WHERE telegram_id=?", session.telegram_id).toArray()[0];
        if (!isPromoEligible(definition, account?.username)) {
          return Response.json({ error: "Этот промокод предназначен для другого аккаунта", code: "not_eligible" }, { status: 403 });
        }
      }
      const rewards = definition.rewards && typeof definition.rewards === "object" && !Array.isArray(definition.rewards) ? definition.rewards : {};
      const allowedKeys = ["coins", "crystals", "meteors", "accountXp", "characterId"];
      if (Object.keys(rewards).some(key => !allowedKeys.includes(key)) || !Object.keys(rewards).length ||
          ["coins", "crystals", "meteors", "accountXp"].some(key => rewards[key] !== undefined && (!Number.isSafeInteger(rewards[key]) || rewards[key] <= 0 || rewards[key] > 1000000000)) ||
          (rewards.characterId !== undefined && (typeof rewards.characterId !== "string" || !Object.prototype.hasOwnProperty.call(SERVER_HERO_RARITY, rewards.characterId)))) {
        return Response.json({ error: "Награда промокода настроена некорректно", code: "invalid_definition" }, { status: 503 });
      }
      const now = Date.now();
      const result = this.ctx.storage.transactionSync(() => {
        const prior = this.ctx.storage.sql.exec("SELECT id FROM promo_redemptions WHERE code=? AND telegram_id=?", code, session.telegram_id).toArray()[0];
        if (prior) return { ok: false, status: 409, error: "Ты уже активировал этот промокод", code: "already_redeemed" };
        const maxUses = Number(definition.maxUses) || 0;
        if (maxUses > 0) {
          const used = Number(this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM promo_redemptions WHERE code=?", code).toArray()[0]?.n) || 0;
          if (used >= maxUses) return { ok: false, status: 409, error: "Лимит активаций этого промокода исчерпан", code: "limit_reached" };
        }
        const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", session.telegram_id).toArray()[0];
        if (!row) return { ok: false, status: 409, error: "Профиль ещё не создан", code: "profile_missing" };
        let profile;
        try { profile = JSON.parse(row.data_json || "{}"); } catch { profile = null; }
        if (!profile || typeof profile !== "object" || Array.isArray(profile)) return { ok: false, status: 409, error: "Данные профиля повреждены", code: "profile_invalid" };
        const granted = {};
        for (const key of ["coins", "crystals", "accountXp"]) {
          if (rewards[key] === undefined) continue;
          const before = Math.max(0, Math.floor(Number(profile[key]) || 0));
          const after = before + rewards[key];
          if (!Number.isSafeInteger(after)) throw new RangeError("Promo reward balance overflow");
          profile[key] = after;
          granted[key] = rewards[key];
          this.recordEconomyTransaction(session.telegram_id, "promo_code", key === "accountXp" ? "xp" : key, rewards[key], after, { code }, now);
        }
        if (rewards.characterId) {
          profile.owned = Array.isArray(profile.owned) ? profile.owned : [];
          if (!profile.owned.includes(rewards.characterId)) {
            profile.owned.push(rewards.characterId);
            granted.characterId = rewards.characterId;
          } else {
            granted.characterAlreadyOwned = rewards.characterId;
          }
        }
        if (rewards.meteors !== undefined) {
          const wallet = this.ctx.storage.sql.exec("SELECT balance FROM meteor_wallets WHERE telegram_id=?", session.telegram_id).toArray()[0];
          const before = Math.max(0, Math.floor(Number(wallet?.balance) || 0));
          const after = before + rewards.meteors;
          if (!Number.isSafeInteger(after)) throw new RangeError("Promo Meteor balance overflow");
          this.ctx.storage.sql.exec("INSERT INTO meteor_wallets (telegram_id,balance,updated_at) VALUES (?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET balance=excluded.balance,updated_at=excluded.updated_at", session.telegram_id, after, now);
          this.ctx.storage.sql.exec("INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)", crypto.randomUUID(), session.telegram_id, "promo_code", rewards.meteors, after, "completed", "promo_code", code + ":" + session.telegram_id, now, JSON.stringify({ code }));
          granted.meteors = rewards.meteors;
        }
        this.ctx.storage.sql.exec("INSERT INTO promo_redemptions (id,code,telegram_id,redeemed_at,rewards_json) VALUES (?,?,?,?,?)", crypto.randomUUID(), code, session.telegram_id, now, JSON.stringify(granted));
        this.ctx.storage.sql.exec("UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?", JSON.stringify(profile), now, session.telegram_id);
        return { ok: true, code, rewards: granted, profile, updatedAt: now };
      });
      return Response.json(result, { status: result.status || (result.ok ? 200 : 400) });
    }
    if (url.pathname === "/profile/promotion" && request.method === "POST") {
      const result = this.ctx.storage.transactionSync(() => {
        const user = this.ctx.storage.sql.exec("SELECT created_at FROM users WHERE telegram_id=?", session.telegram_id).toArray()[0];
        const cutoffRow = this.ctx.storage.sql.exec("SELECT value FROM app_meta WHERE key='existing_player_gift_cutoff'").toArray()[0];
        const cutoff = Number(cutoffRow?.value) || 0;
        if (!user || Number(user.created_at) >= cutoff) return { ok:true, eligible:false };
        const prior = this.ctx.storage.sql.exec("SELECT granted_at FROM account_promotions WHERE telegram_id=?", session.telegram_id).toArray()[0];
        const existing = this.ctx.storage.sql.exec("SELECT data_json,updated_at FROM profiles WHERE telegram_id=?", session.telegram_id).toArray()[0];
        // The promotion is a server-owned, one-time grant. Never import profile
        // state, currency, skins, or titles from the caller.
        let profile = {};
        if (existing) {
          try { profile = JSON.parse(existing.data_json || "{}"); } catch { profile = {}; }
        }
        if (!profile || typeof profile !== "object" || Array.isArray(profile)) profile = {};
        if (!prior) {
          const now = Date.now();
          profile.coins = Math.max(0, Number(profile.coins) || 0) + 100000;
          this.recordEconomyTransaction(session.telegram_id,"legacy_promotion","coins",100000,profile.coins,{},now);
          profile.crystals = Math.max(0, Number(profile.crystals) || 0) + 100000;
          this.recordEconomyTransaction(session.telegram_id,"legacy_promotion","crystals",100000,profile.crystals,{},now);
          profile.owned = [...new Set([...(Array.isArray(profile.owned) ? profile.owned : []), "pravosudie"])];
          profile._existingPlayerGift = 1;
          const data = JSON.stringify(profile);
          this.ctx.storage.sql.exec("INSERT INTO profiles (telegram_id,data_json,updated_at) VALUES (?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET data_json=excluded.data_json,updated_at=excluded.updated_at", session.telegram_id, data, now);
          this.ctx.storage.sql.exec("INSERT INTO account_promotions (telegram_id,granted_at) VALUES (?,?)", session.telegram_id, now);
          return { ok:true, eligible:true, granted:true, profile, updatedAt:now };
        }
        return { ok:true, eligible:true, granted:false, profile, updatedAt:existing?.updated_at||0 };
      });
      return Response.json(result);
    }
    if (url.pathname === "/profile" && request.method === "GET") {
      const row = this.ctx.storage.sql.exec("SELECT data_json, updated_at FROM profiles WHERE telegram_id = ?", session.telegram_id).toArray()[0];
      let profile = null;
      if (row) { try { profile = JSON.parse(row.data_json); } catch { profile = null; } }
      const ledger=this.ctx.storage.sql.exec("SELECT rating,wins,losses,matches FROM ranked_ratings WHERE user_id=?",session.telegram_id).toArray()[0];
      if(profile&&ledger)profile.rating=Number(ledger.rating)||0;
      return Response.json({ profile, updatedAt: row?.updated_at || 0 });
    }
    if (url.pathname === "/economy/transactions" && request.method === "GET") {
      const rows = this.ctx.storage.sql.exec(
        "SELECT id,kind,currency,amount,balance_after,created_at,details_json FROM economy_transactions WHERE telegram_id=? ORDER BY created_at DESC LIMIT 100",
        session.telegram_id
      ).toArray();
      return Response.json({ ok:true, transactions:rows.map(row => ({ id:row.id,kind:row.kind,currency:row.currency,amount:Number(row.amount)||0,balanceAfter:Number(row.balance_after)||0,createdAt:Number(row.created_at)||0,details:(()=>{try{return JSON.parse(row.details_json||"{}");}catch{return {};}})() })) });
    }
    if (url.pathname === "/economy/open-skin-crate" && request.method === "POST") {
      const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", session.telegram_id).toArray()[0];
      if (!row) return Response.json({ error: "Profile not initialized" }, { status: 409 });
      let profile; try { profile = JSON.parse(row.data_json || "{}"); } catch { profile = null; }
      if (!profile || typeof profile !== "object" || Array.isArray(profile)) return Response.json({ error: "Profile data is invalid" }, { status: 409 });
      const cost = 500, crystals = Math.max(0, Math.floor(Number(profile.crystals) || 0));
      if (crystals < cost) return Response.json({ error: "Not enough crystals", code: "INSUFFICIENT_CRYSTALS" }, { status: 409 });
      const pools = { 1: [], 2: [], 3: [] };
      for (const [id, skin] of Object.entries(SERVER_SKIN_CATALOG)) pools[skin.rar].push(id);
      if (Object.values(pools).some(pool => !pool.length)) return Response.json({ error: "Skin catalog is incomplete" }, { status: 503 });
      const value = new Uint32Array(1); crypto.getRandomValues(value);
      const rarityRoll = value[0] / 4294967296 * 100;
      const rarity = rarityRoll < 70 ? 1 : rarityRoll < 95 ? 2 : 3;
      crypto.getRandomValues(value);
      const skinId = pools[rarity][Math.floor(value[0] / 4294967296 * pools[rarity].length)];
      profile.crystals = crystals - cost;
      profile.skinOwned = Array.isArray(profile.skinOwned) ? profile.skinOwned : [];
      profile.coins = Math.max(0, Math.floor(Number(profile.coins) || 0));
      const isNew = !profile.skinOwned.includes(skinId);
      const duplicateCoins = isNew ? 0 : ([0, 80, 180, 400][rarity] || 80);
      if (isNew) profile.skinOwned.push(skinId); else profile.coins += duplicateCoins;
      const updatedAt = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.recordEconomyTransaction(session.telegram_id,"skin_crate","crystals",-cost,profile.crystals,{skinId,rarity,isNew},updatedAt);
        if (duplicateCoins) this.recordEconomyTransaction(session.telegram_id,"skin_duplicate_compensation","coins",duplicateCoins,profile.coins,{skinId,rarity},updatedAt);
        evaluateServerAchievementsAndTasks(
          profile,
          updatedAt,
          (kind, currency, amount, after, details) => this.recordEconomyTransaction(session.telegram_id, kind, currency, amount, after, details, updatedAt),
          Object.keys(SERVER_HERO_RARITY).length,
        );
        this.ctx.storage.sql.exec("UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?", JSON.stringify(profile), updatedAt, session.telegram_id);
      });
      return Response.json({ ok: true, skinId, rarity, isNew, duplicateCoins, profile, updatedAt });
    }
    if (url.pathname === "/economy/profile-frame" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const frameId = String(body?.frameId || ""), action = String(body?.action || "");
      if (!Object.prototype.hasOwnProperty.call(SERVER_PROFILE_FRAMES, frameId) || !["purchase", "equip"].includes(action)) return Response.json({ error: "Invalid frame action" }, { status: 400 });
      const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", session.telegram_id).toArray()[0];
      if (!row) return Response.json({ error: "Profile not initialized" }, { status: 409 });
      let profile; try { profile = JSON.parse(row.data_json || "{}"); } catch { profile = null; }
      if (!profile || typeof profile !== "object" || Array.isArray(profile)) return Response.json({ error: "Profile data is invalid" }, { status: 409 });
      profile.unlockedFrames = Array.isArray(profile.unlockedFrames) ? profile.unlockedFrames : [];
      if (action === "purchase") {
        if (SERVER_PROFILE_FRAMES[frameId] !== true) return Response.json({ error: "Frame is earned through verified achievements, not purchased", code: "FRAME_REQUIRES_VERIFIED_PROGRESS" }, { status: 403 });
        if (profile.unlockedFrames.includes(frameId)) return Response.json({ error: "Frame already unlocked" }, { status: 409 });
        const crystals = Math.max(0, Math.floor(Number(profile.crystals) || 0));
        if (crystals < 5000) return Response.json({ error: "Not enough crystals", code: "INSUFFICIENT_CRYSTALS" }, { status: 409 });
        profile.crystals = crystals - 5000;
        profile.unlockedFrames.push(frameId);
      } else if (!profile.unlockedFrames.includes(frameId)) {
        return Response.json({ error: "Frame is not unlocked by verified server progress", code: "FRAME_NOT_UNLOCKED" }, { status: 403 });
      }
      profile.profileFrameId = frameId;
      const updatedAt = Date.now();
      this.ctx.storage.transactionSync(() => {
        if (action === "purchase") this.recordEconomyTransaction(session.telegram_id,"profile_frame_purchase","crystals",-5000,profile.crystals,{frameId},updatedAt);
        this.ctx.storage.sql.exec("UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?", JSON.stringify(profile), updatedAt, session.telegram_id);
      });
      return Response.json({ ok: true, action, profile, updatedAt });
    }
    if (url.pathname === "/economy/equip-skin" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const skinId = String(body?.skinId || "");
      if (!Object.prototype.hasOwnProperty.call(SERVER_SKIN_CATALOG, skinId)) return Response.json({ error: "Unknown skin" }, { status: 400 });
      const skin = SERVER_SKIN_CATALOG[skinId];
      const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", session.telegram_id).toArray()[0];
      if (!row) return Response.json({ error: "Profile not initialized" }, { status: 409 });
      let profile; try { profile = JSON.parse(row.data_json || "{}"); } catch { profile = null; }
      if (!profile || !Array.isArray(profile.skinOwned) || !profile.skinOwned.includes(skinId)) return Response.json({ error: "Skin is not owned" }, { status: 403 });
      profile.skinEquipped = profile.skinEquipped && typeof profile.skinEquipped === "object" && !Array.isArray(profile.skinEquipped) ? profile.skinEquipped : {};
      profile.skinEquipped[skin.charId] = skinId;
      const updatedAt = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?", JSON.stringify(profile), updatedAt, session.telegram_id);
      });
      return Response.json({ ok: true, profile, updatedAt });
    }

    if (url.pathname === "/economy/open-crate" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const count = Number(body?.count);
      if (![1, 10].includes(count)) return Response.json({ error: "Invalid crate count" }, { status: 400 });
      const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", session.telegram_id).toArray()[0];
      if (!row) return Response.json({ error: "Profile not initialized" }, { status: 409 });
      let profile; try { profile = JSON.parse(row.data_json || "{}"); } catch { profile = null; }
      if (!profile || typeof profile !== "object" || Array.isArray(profile)) return Response.json({ error: "Profile data is invalid" }, { status: 409 });
      const cost = count === 1 ? 100 : 900;
      const coins = Math.max(0, Math.floor(Number(profile.coins) || 0));
      if (coins < cost) return Response.json({ error: "Not enough coins", code: "INSUFFICIENT_COINS" }, { status: 409 });
      const pools = {};
      for (const [id, rarity] of Object.entries(SERVER_HERO_RARITY)) (pools[rarity] ||= []).push(id);
      if ([1, 2, 3, 4, 5, 6].some(r => !pools[r]?.length)) return Response.json({ error: "Character roster is incomplete" }, { status: 503 });
      const randomUnit = () => {
        const value = new Uint32Array(1);
        crypto.getRandomValues(value);
        return value[0] / 4294967296;
      };
      profile.owned = Array.isArray(profile.owned) ? profile.owned : [];
      profile.summons = Math.max(0, Math.floor(Number(profile.summons) || 0));
      profile.sinceEpic = Math.max(0, Math.floor(Number(profile.sinceEpic) || 0));
      profile.sinceLeg = Math.max(0, Math.floor(Number(profile.sinceLeg) || 0));
      profile.coins = coins - cost;
      let duplicateCharacterCount = 0;
      profile.crystals = Math.max(0, Math.floor(Number(profile.crystals) || 0));
      profile.accountXp = Math.max(0, Math.floor(Number(profile.accountXp) || 0)) + count * 25;
      profile.summons += count;
      const rewards = [];
      for (let i = 0; i < count; i++) {
        profile.sinceEpic++;
        profile.sinceLeg++;
        const secretDrop = randomUnit() < 0.0001;
        const roll = randomUnit() * 100;
        const rolledRarity = secretDrop ? 6 : roll < 65 ? 1 : roll < 90 ? 2 : roll < 97 ? 3 : roll < 99 ? 4 : 5;
        const pity = applyCharacterCratePity(rolledRarity, profile.sinceEpic, profile.sinceLeg);
        const rarity = pity.rarity;
        profile.sinceEpic = pity.sinceEpic;
        profile.sinceLeg = pity.sinceLeg;
        const pool = pools[rarity];
        const id = pool[Math.floor(randomUnit() * pool.length)];
        const isNew = !profile.owned.includes(id);
        if (isNew) profile.owned.push(id);
        else { profile.crystals += 5; duplicateCharacterCount++; }
        rewards.push({ id, rarity, isNew });
      }
      const updatedAt = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.recordEconomyTransaction(session.telegram_id,"character_crate","coins",-cost,profile.coins,{count,rewards},updatedAt);
        if (duplicateCharacterCount) this.recordEconomyTransaction(session.telegram_id,"character_duplicate_compensation","crystals",duplicateCharacterCount*5,profile.crystals,{count:duplicateCharacterCount},updatedAt);
        evaluateServerAchievementsAndTasks(
          profile,
          updatedAt,
          (kind, currency, amount, after, details) => this.recordEconomyTransaction(session.telegram_id, kind, currency, amount, after, details, updatedAt),
          Object.keys(SERVER_HERO_RARITY).length,
        );
        this.ctx.storage.sql.exec("UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?", JSON.stringify(profile), updatedAt, session.telegram_id);
      });
      return Response.json({ ok: true, count, cost, rewards, profile, updatedAt });
    }

    if (url.pathname === "/economy/hero-upgrade" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "Invalid request" }, { status: 400 });
      const heroId = String(body.heroId || "");
      const action = String(body.action || "upgrade");
      const key = String(body.key || "");
      if (!Object.prototype.hasOwnProperty.call(SERVER_HERO_RARITY, heroId)) return Response.json({ error: "Unknown character" }, { status: 400 });
      const rarity = SERVER_HERO_RARITY[heroId];
      const cap = SERVER_UPGRADE_CAPS[rarity];
      const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", session.telegram_id).toArray()[0];
      if (!row) return Response.json({ error: "Profile not initialized" }, { status: 409 });
      let profile; try { profile = JSON.parse(row.data_json || "{}"); } catch { profile = null; }
      if (!profile || typeof profile !== "object" || Array.isArray(profile)) return Response.json({ error: "Profile data is invalid" }, { status: 409 });
      const owned = Array.isArray(profile.owned) ? profile.owned : [];
      if (!owned.includes(heroId)) return Response.json({ error: "Character is not owned" }, { status: 403 });
      profile.heroProgress = profile.heroProgress && typeof profile.heroProgress === "object" && !Array.isArray(profile.heroProgress) ? profile.heroProgress : {};
      profile.heroUpgrades = profile.heroUpgrades && typeof profile.heroUpgrades === "object" && !Array.isArray(profile.heroUpgrades) ? profile.heroUpgrades : {};
      const storedProgress = profile.heroProgress[heroId];
      const storedUpgrades = profile.heroUpgrades[heroId];
      const progress = storedProgress && typeof storedProgress === "object" && !Array.isArray(storedProgress)
        ? storedProgress : { xp: 0, skillPoints: 0 };
      const upgrades = storedUpgrades && typeof storedUpgrades === "object" && !Array.isArray(storedUpgrades)
        ? storedUpgrades : { power: 0, vitality: 0, guard: 0 };
      for (const field of ["power", "vitality", "guard"]) {
        upgrades[field] = Math.min(cap, Math.max(0, Math.floor(Number(upgrades[field]) || 0)));
      }
      progress.xp = Math.max(0, Math.floor(Number(progress.xp) || 0));
      progress.skillPoints = Math.max(0, Math.floor(Number(progress.skillPoints) || 0));
      if (action === "reset") {
        const spent = upgrades.power + upgrades.vitality + upgrades.guard;
        progress.skillPoints += spent;
        profile.heroUpgrades[heroId] = { power: 0, vitality: 0, guard: 0 };
        profile.heroProgress[heroId] = progress;
        const updatedAt = Date.now();
        this.ctx.storage.transactionSync(() => {
          if (spent) this.recordEconomyTransaction(session.telegram_id,"hero_upgrade_reset","skill_points",spent,progress.skillPoints,{heroId},updatedAt);
          this.ctx.storage.sql.exec("UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?", JSON.stringify(profile), updatedAt, session.telegram_id);
        });
        return Response.json({ ok: true, action, refundedPoints: spent, profile, updatedAt });
      }
      if (action !== "upgrade" || !["power", "vitality", "guard"].includes(key)) return Response.json({ error: "Invalid upgrade action" }, { status: 400 });
      if (progress.skillPoints < 1) return Response.json({ error: "No skill points available" }, { status: 409 });
      if (upgrades[key] >= cap) return Response.json({ error: "Upgrade cap reached" }, { status: 409 });
      const cost = 50 * (upgrades[key] + 1);
      const coins = Math.max(0, Math.floor(Number(profile.coins) || 0));
      if (coins < cost) return Response.json({ error: "Not enough coins", code: "INSUFFICIENT_COINS" }, { status: 409 });
      profile.coins = coins - cost;
      progress.skillPoints -= 1;
      upgrades[key] += 1;
      profile.heroProgress[heroId] = progress;
      profile.heroUpgrades[heroId] = upgrades;
      const updatedAt = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.recordEconomyTransaction(session.telegram_id,"hero_upgrade","coins",-cost,profile.coins,{heroId,key,skillPointSpent:1},updatedAt);
        this.ctx.storage.sql.exec("UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?", JSON.stringify(profile), updatedAt, session.telegram_id);
      });
      return Response.json({ ok: true, action, cost, cap, profile, updatedAt });
    }

    if (url.pathname === "/profile/loadout" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const result = this.ctx.storage.transactionSync(() => {
        const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", session.telegram_id).toArray()[0];
        if (!row) return { status: 409, body: { error: "Profile not initialized" } };
        let profile;
        try { profile = JSON.parse(row.data_json || "{}"); } catch { profile = null; }
        if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
          return { status: 409, body: { error: "Profile data is invalid" } };
        }
        const now = Date.now();
        const updated = applyServerLoadoutUpdate(profile, body, SERVER_HERO_RARITY, now);
        if (!updated.ok) return { status: updated.status || 400, body: { error: updated.error || "Invalid loadout" } };
        this.ctx.storage.sql.exec("UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?", JSON.stringify(updated.profile), now, session.telegram_id);
        return { status: 200, body: { ok: true, profile: updated.profile, updatedAt: now } };
      });
      return Response.json(result.body, { status: result.status });
    }

    if (url.pathname === "/progression/battle" && request.method === "POST") {
      const body = await request.json().catch(() => null);
      const result = this.ctx.storage.transactionSync(() => {
        const row = this.ctx.storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", session.telegram_id).toArray()[0];
        if (!row) return { status: 409, body: { error: "Profile not initialized" } };
        let profile;
        try { profile = JSON.parse(row.data_json || "{}"); } catch { profile = null; }
        if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
          return { status: 409, body: { error: "Profile data is invalid" } };
        }
        const now = Date.now();
        const settled = applyServerBattleProgression(
          profile,
          body,
          SERVER_HERO_RARITY,
          now,
          (kind, currency, amount, after, details) => this.recordEconomyTransaction(session.telegram_id, kind, currency, amount, after, details, now),
        );
        if (!settled.ok) {
          return { status: settled.status || 400, body: { error: settled.error || "Invalid battle progression", code: settled.code } };
        }
        this.ctx.storage.sql.exec("UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?", JSON.stringify(settled.profile), now, session.telegram_id);
        return {
          status: 200,
          body: {
            ok: true,
            rewardCoins: settled.rewardCoins,
            rewardCry: settled.rewardCry,
            battleXp: settled.battleXp,
            profile: settled.profile,
            updatedAt: now,
          },
        };
      });
      return Response.json(result.body, { status: result.status });
    }

    if (url.pathname === "/profile" && request.method === "PUT") {
      // Client-supplied profile snapshots are never authoritative.
      return Response.json(
        { error: "Profile is read-only; client profile writes are disabled", code: "PROFILE_WRITE_DISABLED" },
        { status: 403 },
      );
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  }
}
