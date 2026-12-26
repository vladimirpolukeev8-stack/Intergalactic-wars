import test from "node:test";
import assert from "node:assert/strict";
import { getPromoDefinition, normalizePromoCode } from "../src/promo-codes.js";

test("promo codes are normalized and malformed input is rejected", () => {
  assert.equal(normalizePromoCode("  test-2026  "), "TEST-2026");
  assert.equal(normalizePromoCode("bad code"), "");
  assert.equal(normalizePromoCode(null), "");
});

test("unknown promo codes fail closed", () => {
  assert.deepEqual(getPromoDefinition("NOT-DEFINED", 1796500000000), {
    ok: false, reason: "not_found",
  });
});

test("START grants the configured rewards with a 50-redemption cap", () => {
  const result = getPromoDefinition("  sTaRt  ", 1796500000000);
  assert.equal(result.ok, true);
  assert.equal(result.code, "START");
  assert.deepEqual(result.definition.rewards, { coins: 2000, crystals: 1000 });
  assert.equal(result.definition.maxUses, 50);
  assert.equal(result.definition.expiresAt, 0);
});
