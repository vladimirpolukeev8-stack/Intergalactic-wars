// Server-owned promotional rewards. Add new entries here only after the owner
// supplies the exact code, reward bundle, expiry and redemption limit.
export const PROMO_CODES = Object.freeze({});

export function normalizePromoCode(value) {
  if (typeof value !== "string") return "";
  const code = value.trim().toUpperCase();
  return /^[A-Z0-9_-]{4,40}$/.test(code) ? code : "";
}

export function getPromoDefinition(value, now = Date.now()) {
  const code = normalizePromoCode(value);
  if (!code) return { ok: false, reason: "invalid_code" };
  const definition = PROMO_CODES[code];
  if (!definition) return { ok: false, reason: "not_found" };
  if (!Number.isSafeInteger(now) || now <= 0) return { ok: false, reason: "invalid_time" };
  const expiresAt = Number(definition.expiresAt) || 0;
  const maxUses = Number(definition.maxUses) || 0;
  if (expiresAt > 0 && now > expiresAt) return { ok: false, reason: "expired" };
  if (maxUses < 0 || !Number.isSafeInteger(maxUses)) return { ok: false, reason: "invalid_definition" };
  return { ok: true, code, definition };
}
