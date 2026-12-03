import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const server = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const client = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

test("profile API rejects all client snapshot writes", () => {
  const start = server.indexOf('if (url.pathname === "/profile" && request.method === "PUT")');
  assert.notEqual(start, -1, "profile PUT route must remain explicitly guarded");
  const end = server.indexOf('return Response.json({ error: "Not found" }, { status: 404 });', start);
  const route = server.slice(start, end);
  assert.match(route, /status:\s*403/);
  assert.match(route, /PROFILE_WRITE_DISABLED/);
  assert.doesNotMatch(route, /INSERT INTO profiles|UPDATE profiles|body\.state/);
});

test("existing-player promotion never trusts client-supplied profile, skins, or titles", () => {
  const start = server.indexOf('if (url.pathname === "/profile/promotion" && request.method === "POST")');
  const end = server.indexOf('if (url.pathname === "/profile" && request.method === "GET")', start);
  const route = server.slice(start, end);
  assert.match(route, /if \(!prior\)/);
  assert.match(route, /INSERT INTO account_promotions/);
  assert.match(route, /"pravosudie"/);
  assert.doesNotMatch(route, /request\.json|body\.state|body\.skinIds|body\.titleIds/);
  assert.doesNotMatch(route, /!prior \|\| profile\._existingPlayerGift/);
});

test("client no longer sends profile PUT requests", () => {
  assert.doesNotMatch(client, /method:\s*"PUT"[\s\S]{0,500}\/api\/profile/);
  assert.match(client, /Cloud profile snapshots are read-only/);
});

test("client-reported ranked results cannot change the rating ledger", () => {
  assert.match(server, /SERVER_RESULT_VALIDATION_REQUIRED/);
  assert.match(server, /new Set\(\["input", "action", "snapshot", "hit", "leave", "ping"\]\)/);
  assert.doesNotMatch(server, /new Set\(\[[^\]]*"ranked-result"/);
});

test("ranked matchmaking reads rating from the server ledger", () => {
  assert.match(server, /SELECT rating FROM ranked_ratings WHERE user_id=/);
  assert.match(server, /rating = Math\.max\(0, Math\.min\(100000, Math\.round\(Number\(identity\.rating\)\)\)\)/);
  assert.match(server, /const legacyRating = 1000/);
});


test("AccountStore rejects every unverified ranked settlement request", () => {
  const start = server.indexOf('if (url.pathname === "/ranked/report" && request.method === "POST")');
  assert.notEqual(start, -1);
  const end = server.indexOf('if (url.pathname === "/ticket/consume" && request.method === "POST")', start);
  const route = server.slice(start, end);
  assert.match(route, /SERVER_RESULT_VALIDATION_REQUIRED/);
  assert.match(route, /status:\s*403/);
  assert.match(route, /return Response\.json/);
  assert.doesNotMatch(route.slice(0, route.indexOf("const body")), /request\.json/);
});


test("hero upgrades are server-validated against owned character, skill points, rarity cap and coin balance", () => {
  assert.match(server, /SERVER_HERO_RARITY = Object\.freeze/);
  assert.match(server, /SERVER_UPGRADE_CAPS/);
  assert.match(server, /owned\.includes\(heroId\)/);
  assert.match(server, /progress\.skillPoints < 1/);
  assert.match(server, /upgrades\[key\] >= cap/);
  assert.match(server, /coins < cost/);
  assert.match(server, /INSERT OR IGNORE INTO profiles/);
});

test("client hero upgrades call the server and apply the returned profile", () => {
  assert.match(client, /cloudHeroUpgrade\("upgrade"/);
  assert.match(client, /cloudHeroUpgrade\("reset"/);
  assert.match(client, /api\/economy\/hero-upgrade/);
  assert.match(client, /Once authenticated, the server snapshot is the only source of progression/);
});

test("economy changes persist profile and ledger atomically", () => {
  const start = server.indexOf('if (url.pathname === "/economy/hero-upgrade" && request.method === "POST")');
  const end = server.indexOf('if (url.pathname === "/profile" && request.method === "PUT")', start);
  const route = server.slice(start, end);
  assert.match(route, /recordEconomyTransaction\(session\.telegram_id,"hero_upgrade","coins",-cost/);
  assert.match(route, /transactionSync\(\(\) =>/);
  const seasonStart = server.indexOf("grantSeasonReward(userId, now)");
  const seasonEnd = server.indexOf("async fetch(request)", seasonStart);
  assert.match(server.slice(seasonStart, seasonEnd), /transactionSync\(\(\) => \{[\s\S]*recordEconomyTransaction/);
});

test("catalogue lookups reject inherited object properties", () => {
  assert.match(server, /hasOwnProperty\.call\(SERVER_HERO_RARITY, heroId\)/);
  assert.match(server, /hasOwnProperty\.call\(SERVER_PROFILE_FRAMES, frameId\)/);
  assert.match(server, /hasOwnProperty\.call\(SERVER_SKIN_CATALOG, skinId\)/);
});

test("special reference grant is gated by immutable Telegram ID, not username", () => {
  assert.match(server, /REFERENCE_ACCOUNT_TELEGRAM_ID/);
  assert.doesNotMatch(server, /user\.username\s*\|\|\s*""\)\.toLowerCase\(\)\s*===\s*"ostonovite"/);
});

test("public request boundaries use bounded JSON parsing and Telegram initData rejects duplicate keys", () => {
  assert.match(server, /readJsonBody\(request, 16 \* 1024\)/);
  assert.match(server, /readJsonBody\(request, 64 \* 1024\)/);
  assert.match(server, /const seenKeys = new Set\(\)/);
  assert.match(server, /Duplicate Telegram initData parameter/);
  const apiStart = server.indexOf('if (url.pathname === "/api/profile" && request.method === "PUT")');
  const apiRoute = server.slice(apiStart, apiStart + 360);
  assert.match(apiRoute, /PROFILE_WRITE_DISABLED/);
  assert.match(apiRoute, /status: 403/);
});
