// Server-owned promotional rewards. Add new entries here only after the owner
// supplies the exact code, reward bundle, expiry and redemption limit.
export const PROMO_CODES = Object.freeze({
  "OSTONOVITE500": Object.freeze({
    rewards: Object.freeze({ meteors: 500 }),
    expiresAt: 0,
    maxUses: 1,
    allowedTelegramUsernames: Object.freeze(["ostonovite"]),
  }),
  START: Object.freeze({
    rewards: Object.freeze({ coins: 2000, crystals: 1000 }),
    expiresAt: 0,
    maxUses: 50,
  }),
});

export function normalizePromoCode(value) {
  if (typeof value !== "string") return "";
  const code = value.trim().toUpperCase();
  return /^[A-Z0-9_-]{4,40}$/.test(code) ? code : "";
}

export function getPromoDefinition(value, now = Date.now()) {
  const code = normalizePromoCode(value);
  if (!code) return { ok: false, reason: "invalid_code" };
  const definition = PROMO_CODES[code];
  if (definition === undefined) return { ok: false, reason: "not_found" };
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) return { ok: false, reason: "invalid_definition" };
  if (!Number.isSafeInteger(now) || now <= 0) return { ok: false, reason: "invalid_time" };
  const expiresAt = definition.expiresAt === undefined ? 0 : Number(definition.expiresAt);
  const maxUses = definition.maxUses === undefined ? 0 : Number(definition.maxUses);
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0 || !Number.isSafeInteger(maxUses) || maxUses < 0) return { ok: false, reason: "invalid_definition" };
  if (expiresAt > 0 && now > expiresAt) return { ok: false, reason: "expired" };
  return { ok: true, code, definition };
}

export function isPromoEligible(definition, username) {
  const allowed = definition?.allowedTelegramUsernames;
  if (allowed === undefined) return true;
  if (!Array.isArray(allowed) || allowed.some(value => typeof value !== "string")) return false;
  const normalized = typeof username === "string" ? username.replace(/^@/, "").trim().toLowerCase() : "";
  return normalized.length > 0 && allowed.some(value => value.replace(/^@/, "").trim().toLowerCase() === normalized);
}
