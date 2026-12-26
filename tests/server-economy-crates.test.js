import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const client = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const pityRules = readFileSync(new URL("../src/character-crate-rules.js", import.meta.url), "utf8");

test("character crates are rolled and charged by AccountStore", () => {
  assert.match(source, /url\.pathname === "\/economy\/open-crate"/);
  assert.match(source, /crypto\.getRandomValues\(value\)/);
  assert.match(source, /const cost = count === 1 \? 100 : 900/);
  assert.match(source, /profile\.owned\.push\(id\)/);
  assert.match(source, /profile\.crystals \+= 5/);
  assert.match(source, /profile\.accountXp[\s\S]{0,120}\+ count \* 25/);
  const summon = client.slice(client.indexOf("async function summon(n) {"), client.indexOf("function ", client.indexOf("async function summon(n) {") + 30));
  assert.doesNotMatch(summon, /Math\.random\(\)/);
  assert.match(summon, /cloudOpenCharacterCrate\(n\)/);
});

test("skin crates and equipped skins are server validated", () => {
  assert.match(source, /SERVER_SKIN_CATALOG/);
  assert.match(source, /url\.pathname === "\/economy\/open-skin-crate"/);
  assert.match(source, /url\.pathname === "\/economy\/equip-skin"/);
  assert.match(source, /profile\.skinOwned\.includes\(skinId\)/);
  assert.match(client, /cloudOpenSkinCrate\(\)/);
  assert.match(client, /cloudEquipSkin\(sk\.id\)/);
});

test("profile frame purchases and equip actions require server-owned state", () => {
  assert.match(source, /url\.pathname === "\/economy\/profile-frame"/);
  assert.match(source, /SERVER_PROFILE_FRAMES\[frameId\] !== true/);
  assert.match(source, /profile\.unlockedFrames\.includes\(frameId\)/);
  assert.match(client, /cloudProfileFrame\("purchase", frameId\)/);
});

test("character crate preserves the configured secret drop and pity distribution", () => {
  assert.match(source, /const secretDrop = randomUnit\(\) < 0\.003/);
  assert.match(source, /secretDrop \? 6 : roll < 65 \? 1 : roll < 90 \? 2 : roll < 97 \? 3 : roll < 99 \? 4 : 5/);
  assert.match(source, /applyCharacterCratePity\(rolledRarity, profile\.sinceEpic, profile\.sinceLeg\)/);
  assert.match(pityRules, /if \(rarity !== 6\)/);
});
test("crate reward events still refresh achievement and task checks", () => {
  assert.match(client, /async function summon\(n\)[\s\S]{0,800}updateTaskProgress\("summon"\)/);
  assert.match(client, /async function openSkinCrate\(\)[\s\S]{0,700}updateTaskProgress\("summon"\)/);
});

test("server records economy mutations in a per-account audit ledger", () => {
  assert.match(source, /CREATE TABLE IF NOT EXISTS economy_transactions/);
  assert.match(source, /recordEconomyTransaction\(userId, kind, currency, amount, balanceAfter/);
  assert.match(source, /character_crate/);
  assert.match(source, /skin_crate/);
  assert.match(source, /profile_frame_purchase/);
  assert.match(source, /hero_upgrade/);
  assert.match(source, /legacy_promotion/);
  assert.match(source, /season_reward/);
  assert.match(source, /url\.pathname === "\/economy\/transactions"/);
});

test("every economy API proxy strips a Bearer prefix correctly", () => {
  const routes = [
    "/api/economy/transactions",
    "/api/economy/open-skin-crate",
    "/api/economy/profile-frame",
    "/api/economy/equip-skin",
    "/api/economy/open-crate",
    "/api/economy/hero-upgrade"
  ];
  for (const route of routes) {
    const start = source.indexOf('url.pathname === "' + route + '"');
    assert.notEqual(start, -1, "missing proxy " + route);
    const snippet = source.slice(start, start + 650);
    assert.match(snippet, /replace\(\/\^Bearer\\s\+\/i/);
  }
});

test("pity helper is imported and UI retries re-enable the upgrade button", () => {
  assert.match(source, /import \{ applyCharacterCratePity \} from "\.\/character-crate-rules\.js"/);
  const start = client.indexOf('document.querySelectorAll("[data-upgrade]")');
  const end = client.indexOf('const resetUp', start);
  const handler = client.slice(start, end);
  assert.match(handler, /try \{/);
  assert.match(handler, /finally \{/);
  assert.match(handler, /if \(b\.isConnected\) b\.disabled = false/);
});

test("profile promo redemption is server-side and visible in the profile", () => {
  assert.match(source, /url\\.pathname === "\\/profile\\/promo\\/redeem"/);
  assert.match(source, /UNIQUE\\(code,telegram_id\\)/);
  assert.match(source, /promo_redemptions/);
  assert.match(source, /rewards\\.meteors/);
  assert.match(source, /rewards\\.characterId/);
  assert.match(client, /id="profilePromoInput"/);
  assert.match(client, /data-promo-redeem/);
  assert.match(client, /cloudRedeemPromo\\(code\\)/);
});
