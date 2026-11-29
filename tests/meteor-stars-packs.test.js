import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { METEOR_PACKS, findMeteorPack } from "../src/meteor-stars-packs.js";
import { createMeteorOrder } from "../src/meteor-stars-orders.js";

test("meteor pack catalogue is valid and has unique ids", () => {
  assert.ok(METEOR_PACKS.length >= 1);
  const ids = new Set();
  for (const pack of METEOR_PACKS) {
    assert.match(pack.id, /^[a-z0-9_-]{1,48}$/);
    assert.ok(!ids.has(pack.id), "duplicate pack id: " + pack.id);
    ids.add(pack.id);
    assert.ok(Number.isSafeInteger(pack.meteors) && pack.meteors > 0, pack.id + ": meteors");
    assert.ok(Number.isSafeInteger(pack.stars) && pack.stars > 0, pack.id + ": stars");
    if (pack.priceRub !== null) {
      assert.ok(Number.isFinite(pack.priceRub) && pack.priceRub >= 0, pack.id + ": priceRub");
    }
  }
});

test("test pack costs one Star and credits five Meteors", () => {
  const pack = findMeteorPack("meteor_test");
  assert.ok(pack, "meteor_test pack must exist");
  assert.equal(pack.meteors, 5);
  assert.equal(pack.stars, 1);
  assert.equal(pack.test, true);
});

test("unknown pack ids are rejected", () => {
  assert.equal(findMeteorPack("meteor_nope"), null);
  assert.equal(findMeteorPack(""), null);
  assert.equal(findMeteorPack(undefined), null);
});

test("one-Star test pack can be ordered", () => {
  let inserted = null;
  const storage = {
    sql: {
      exec(query, ...params) {
        if (query.includes("INSERT INTO meteor_orders")) inserted = params;
        return { toArray: () => [] };
      },
    },
    transactionSync(fn) { return fn(); },
  };
  const order = createMeteorOrder(storage, {
    telegramId: "123456789",
    pack: findMeteorPack("meteor_test"),
    now: 1_760_000_000_000,
  });
  assert.equal(order.starsAmount, 1);
  assert.equal(order.meteors, 5);
  assert.equal(order.packId, "meteor_test");
  assert.ok(inserted, "order row must be inserted");
  assert.equal(inserted[3], 1);
  assert.equal(inserted[4], 5);
});

test("client fallback catalogue mirrors the server catalogue", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const block = html.match(/const METEOR_SHOP_FALLBACK_PACKS = \[([\s\S]*?)\];/);
  assert.ok(block, "fallback catalogue must exist");
  const clientPacks = new Map();
  for (const match of block[1].matchAll(/\{\s*id:\s*"([^"]+)"[^}]*\}/g)) {
    const id = match[1];
    const stars = Number((match[0].match(/stars:\s*(\d+)/) || [])[1]);
    const meteors = Number((match[0].match(/meteors:\s*(\d+)/) || [])[1]);
    clientPacks.set(id, { stars, meteors });
  }
  for (const pack of METEOR_PACKS) {
    const clientPack = clientPacks.get(pack.id);
    assert.ok(clientPack, "client fallback is missing " + pack.id);
    assert.equal(clientPack.stars, pack.stars, pack.id + ": stars drift");
    assert.equal(clientPack.meteors, pack.meteors, pack.id + ": meteors drift");
  }
});
