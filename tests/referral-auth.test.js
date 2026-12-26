import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");

test("referral start_param is read only after Telegram initData signature verification", () => {
  const verifierStart = source.indexOf("async function verifyTelegramInitData");
  const verifierEnd = source.indexOf("async function accountRequest", verifierStart);
  const verifier = source.slice(verifierStart, verifierEnd);
  assert.ok(verifierStart >= 0 && verifierEnd > verifierStart);
  assert.ok(verifier.indexOf("if (mismatch !== 0)") < verifier.indexOf("startParam:"));
  assert.ok(verifier.includes('startParam: /^[A-Za-z0-9_-]{6,64}$/.test(params.get("start_param") || "")'));
});

test("the public auth route forwards the verified start_param, not a request-body referral code", () => {
  const authStart = source.indexOf('url.pathname === "/api/auth/telegram"');
  const authEnd = source.indexOf('url.pathname === "/api/profile/promotion"', authStart);
  const route = source.slice(authStart, authEnd);
  assert.match(route, /verifyTelegramInitData\(parsed\.value\?\.initData/);
  assert.match(route, /accountRequest\(env,\s*"\/session\/create",\s*"POST",\s*\{\s*user,\s*startParam:\s*user\.startParam/);
  assert.doesNotMatch(route, /parsed\.value\?\.startParam|body\?\.startParam/);
});

test("registration rewards are retried idempotently for an existing attribution", () => {
  const start = source.indexOf('url.pathname === "/session/create"');
  const end = source.indexOf('if (url.pathname.startsWith("/social"))', start);
  const route = source.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(route.includes("createReferralAttribution"));
  assert.ok(route.includes("grantReferralRegistrationCoins(this.ctx.storage, { referredId: String(user.id), now })"));
  assert.ok(route.includes("if (!existing && startParam)"));
  assert.ok(route.indexOf("createReferralAttribution") < route.indexOf("grantReferralRegistrationCoins"));
});
