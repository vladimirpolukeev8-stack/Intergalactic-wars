import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyServerBattleProgression,
  applyServerLoadoutUpdate,
  MIN_PVE_SETTLE_MS,
  serverStageReward,
} from "../src/progression-rules.js";

const HERO_MAP = Object.freeze({
  kael: 1,
  vega: 1,
  dorn: 1,
  pravosudie: 6,
});

function baseProfile() {
  return {
    coins: 200,
    crystals: 1200,
    accountXp: 0,
    owned: ["kael", "vega", "dorn"],
    team: ["kael", "vega", "dorn"],
    heroProgress: {},
    heroStats: {},
    heroUpgrades: {},
    skinOwned: [],
    skinEquipped: {},
    unlockedFrames: [],
    unlockedTitles: [],
    activeTitle: "",
    stage: 1,
    cleared: {},
    rating: 1000,
  };
}

test("serverStageReward computes first-clear, repeat-clear, and boss multipliers accurately", () => {
  assert.deepEqual(serverStageReward(1, true), { coins: 80, cry: 40, boss: false });
  assert.deepEqual(serverStageReward(1, false), { coins: 40, cry: 20, boss: false });
  assert.deepEqual(serverStageReward(10, true), { coins: 520, cry: 170, boss: true });
});

test("campaign battle settlement advances stage, awards server coins/XP, and enforces stage locks", () => {
  const profile = baseProfile();
  const tx = [];
  const rec = (kind, currency, amount, balanceAfter, details) => tx.push({ kind, currency, amount, balanceAfter, details });

  const locked = applyServerBattleProgression(profile, { type: "stage", stageIndex: 5, win: true }, HERO_MAP, 10_000, rec);
  assert.equal(locked.ok, false);
  assert.equal(locked.status, 403);
  assert.equal(locked.code, "STAGE_LOCKED");

  const ranked = applyServerBattleProgression(profile, { type: "ranked", win: true }, HERO_MAP, 10_000, rec);
  assert.equal(ranked.ok, false);
  assert.equal(ranked.status, 400);

  const win1 = applyServerBattleProgression(
    profile,
    { type: "stage", stageIndex: 1, win: true, heroIds: ["kael", "pravosudie"], kills: 3, attacks: 12, durationSec: 28, comboBest: 5 },
    HERO_MAP,
    20_000,
    rec,
  );
  assert.equal(win1.ok, true);
  assert.equal(win1.rewardCoins, 80);
  assert.equal(win1.rewardCry, 40);
  assert.equal(profile.coins, 280);
  assert.equal(profile.crystals, 1240);
  assert.equal(profile.stage, 2);
  assert.equal(profile.cleared[1], 1);
  assert.ok(profile.heroProgress.kael.xp >= 90);
  assert.equal(profile.heroProgress.pravosudie, undefined, "unowned hero must not receive XP");

  const spam = applyServerBattleProgression(profile, { type: "stage", stageIndex: 2, win: true }, HERO_MAP, 20_000 + MIN_PVE_SETTLE_MS - 500, rec);
  assert.equal(spam.ok, false);
  assert.equal(spam.status, 429);

  const replay = applyServerBattleProgression(profile, { type: "stage", stageIndex: 1, win: true, kills: 2, attacks: 8, durationSec: 15 }, HERO_MAP, 30_000, rec);
  assert.equal(replay.ok, true);
  assert.equal(replay.rewardCoins, 40);
  assert.equal(profile.coins, 320);
  assert.ok(tx.some((row) => row.kind === "battle_reward" && row.currency === "coins" && row.amount === 80));
});

test("server evaluates completed daily/weekly tasks cleanly once per cycle", () => {
  const profile = baseProfile();
  const tx = [];
  const rec = (kind, currency, amount, balanceAfter, details) => tx.push({ kind, currency, amount, balanceAfter, details });

  let now = Date.UTC(2026, 11, 9, 12, 0, 0);
  for (let i = 0; i < 5; i++) {
    now += 10_000;
    const res = applyServerBattleProgression(profile, { type: "team", win: true, kills: 3, attacks: 12, durationSec: 20 }, HERO_MAP, now, rec);
    assert.equal(res.ok, true);
  }
  // 5 wins * 120 = 600; daily_kills (15->500), daily_attacks (60->650), daily_matches (5->800), weekly_wins (5->800) = 2750 -> total added = 3350
  assert.equal(profile.dailyClaimed.daily_kills, 1);
  assert.equal(profile.dailyClaimed.daily_attacks, 1);
  assert.equal(profile.dailyClaimed.daily_matches, 1);
  assert.equal(profile.weeklyClaimed.weekly_wins, 1);
  assert.equal(profile.coins, 200 + 600 + 500 + 650 + 800 + 800);

  // Additional match in the same period must not double-pay claimed tasks
  now += 10_000;
  applyServerBattleProgression(profile, { type: "team", win: true, kills: 3, attacks: 12, durationSec: 20 }, HERO_MAP, now, rec);
  assert.equal(tx.filter((r) => r.kind === "daily_task" && r.currency === "coins" && r.details?.taskId === "daily_matches").length, 1);
});

test("applyServerLoadoutUpdate validates team against owned heroes and ignores injected currencies", () => {
  const profile = baseProfile();
  const res = applyServerLoadoutUpdate(
    profile,
    {
      team: ["vega", "pravosudie", "dorn"],
      coins: 999999,
      owned: ["pravosudie"],
      control: "touch",
      camMode: "third",
      tutorialSeen: { stage1: true },
      privacy: { partyInvites: "friends" },
    },
    HERO_MAP,
    50_000,
  );
  assert.equal(res.ok, true);
  assert.deepEqual(profile.team, ["vega", null, "dorn"]);
  assert.equal(profile.coins, 200);
  assert.deepEqual(profile.owned, ["kael", "vega", "dorn"]);
  assert.equal(profile.control, "touch");
  assert.equal(profile.camMode, "third");
  assert.equal(profile.tutorialSeen.stage1, true);
  assert.equal(profile.privacy.partyInvites, "friends");
});

test("Worker wires bounded /api/profile/loadout and /api/progression/battle without loosening PUT /api/profile", () => {
  const server = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(server, /url\.pathname === "\/api\/profile\/loadout"/);
  assert.match(server, /url\.pathname === "\/api\/progression\/battle"/);
  assert.match(server, /readJsonBody\(request, 8192\)/);
  assert.match(server, /PROFILE_WRITE_DISABLED/);
});
