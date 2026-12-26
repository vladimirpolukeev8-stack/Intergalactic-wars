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
