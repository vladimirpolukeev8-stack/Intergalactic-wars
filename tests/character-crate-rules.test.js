import test from "node:test";
import assert from "node:assert/strict";
import { applyCharacterCratePity } from "../src/character-crate-rules.js";

test("rare pity never downgrades a mythic roll", () => {
  assert.deepEqual(applyCharacterCratePity(5, 7, 50), {
    rarity: 5, sinceEpic: 0, sinceLeg: 0,
  });
});

test("rare pity upgrades lower rolls but preserves legendary and mythic rolls", () => {
  assert.equal(applyCharacterCratePity(1, 0, 50).rarity, 4);
  assert.equal(applyCharacterCratePity(3, 0, 50).rarity, 4);
  assert.equal(applyCharacterCratePity(4, 0, 50).rarity, 4);
  assert.equal(applyCharacterCratePity(5, 0, 50).rarity, 5);
});

test("epic pity only upgrades common and rare rolls", () => {
  assert.equal(applyCharacterCratePity(1, 15, 2).rarity, 3);
  assert.equal(applyCharacterCratePity(2, 15, 2).rarity, 3);
  assert.equal(applyCharacterCratePity(4, 15, 2).rarity, 4);
});

test("secret drops bypass guarantees and reset pity counters", () => {
  assert.deepEqual(applyCharacterCratePity(6, 50, 50), {
    rarity: 6, sinceEpic: 0, sinceLeg: 0,
  });
});

test("invalid pity state is rejected", () => {
  assert.throws(() => applyCharacterCratePity(7, 0, 0), TypeError);
  assert.throws(() => applyCharacterCratePity(1, -1, 0), TypeError);
  assert.throws(() => applyCharacterCratePity(1, 0, Number.MAX_SAFE_INTEGER + 1), TypeError);
});
