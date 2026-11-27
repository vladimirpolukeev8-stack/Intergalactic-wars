import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyCharacterCratePity } from "../src/character-crate-rules.js";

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
  assert.match(source, /secretDrop \? 6 : roll < 49\.7 \? 1 : roll < 84\.7 \? 2 : roll < 94\.7 \? 3 : roll < 98\.7 \? 4 : 5/);
  assert.match(source, /rarity = applyCharacterCratePity\(profile, rarity\)/);
  assert.match(pityRules, /profile\.sinceEpic >= 15 && rarity < 3/);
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
  const upgradeStart = source.indexOf('url.pathname === "/economy/hero-upgrade"');
  const upgradeHandler = source.slice(upgradeStart, source.indexOf('url.pathname === "/economy/', upgradeStart + 20));
  assert.match(upgradeHandler, /recordEconomyTransaction\([\s\S]{0,180}"hero_upgrade"/);
  assert.match(upgradeHandler, /transactionSync\([\s\S]{0,500}UPDATE profiles SET data_json/);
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


test("legendary pity never downgrades mythic or secret drops", () => {
  const mythic = { sinceLeg: 50, sinceEpic: 15 };
  assert.equal(applyCharacterCratePity(mythic, 5), 5);
  assert.equal(mythic.sinceLeg, 0);
  assert.equal(mythic.sinceEpic, 0);

  const secret = { sinceLeg: 50, sinceEpic: 15 };
  assert.equal(applyCharacterCratePity(secret, 6), 6);
  assert.equal(secret.sinceLeg, 50);
  assert.equal(secret.sinceEpic, 15);
});

test("legendary pity raises lower drops and epic pity raises ordinary drops", () => {
  const legendary = { sinceLeg: 50, sinceEpic: 20 };
  assert.equal(applyCharacterCratePity(legendary, 2), 4);
  assert.equal(legendary.sinceLeg, 0);
  assert.equal(legendary.sinceEpic, 0);

  const epic = { sinceLeg: 10, sinceEpic: 15 };
  assert.equal(applyCharacterCratePity(epic, 1), 3);
  assert.equal(epic.sinceEpic, 0);
  assert.equal(epic.sinceLeg, 10);
});

test("hero upgrade UI restores the button after an API failure", () => {
  const start = client.indexOf('document.querySelectorAll("[data-upgrade]")');
  const handler = client.slice(start, client.indexOf('const resetUp', start));
  assert.match(handler, /try\s*\{/);
  assert.match(handler, /finally\s*\{[\s\S]*b\.isConnected[\s\S]*b\.disabled = false/);
  assert.match(handler, /catch\s*\(error\)/);
});
