import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const client = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

test("character crate result and balances are server authoritative", () => {
  assert.match(source, /url\.pathname === "\/economy\/open-crate"/);
  assert.match(source, /crypto\.getRandomValues\(value\)/);
  assert.match(source, /const cost = count === 1 \? 100 : 900/);
  assert.match(source, /profile\.owned\.push\(id\)/);
  assert.match(source, /profile\.crystals \+= 5/);
  assert.match(source, /profile\.accountXp[\s\S]{0,120}\+ count \* 25/);
  assert.match(client, /cloudOpenCharacterCrate\(n\)/);
  assert.doesNotMatch(client.slice(client.indexOf("async function summon(n) {"), client.indexOf("function ", client.indexOf("async function summon(n) {") + 30)), /Math\.random\(\)/);
});
