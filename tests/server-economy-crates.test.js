import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const client = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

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
