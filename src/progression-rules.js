/**
 * Pure server-authoritative progression, battle reward, task/achievement, and
 * safe-loadout rules shared by AccountStore and unit tests.
 */

export const MAX_SERVER_STAGE = 1000;
export const MIN_PVE_SETTLE_MS = 2500;

export const SERVER_MODE_REWARDS = Object.freeze({
  stage: Object.freeze({ coins: 0, cry: 0, xpBase: 90 }),
  team: Object.freeze({ coins: 120, cry: 25, xpBase: 100 }),
  survival: Object.freeze({ coins: 200, cry: 50, xpBase: 145 }),
  royale: Object.freeze({ coins: 160, cry: 40, xpBase: 120 }),
  raid: Object.freeze({ coins: 260, cry: 80, xpBase: 190 }),
  tournament: Object.freeze({ coins: 220, cry: 60, xpBase: 165 }),
});

export const SERVER_DAILY_TASKS = Object.freeze([
  { id: "daily_kills", type: "kills", goal: 15, coins: 500, crystals: 50 },
  { id: "daily_attacks", type: "attacks", goal: 60, coins: 650, crystals: 75 },
  { id: "daily_matches", type: "matches", goal: 5, coins: 800, crystals: 100 },
]);

export const SERVER_WEEKLY_TASKS = Object.freeze([
  { id: "weekly_kills", type: "kills", goal: 30, coins: 500, crystals: 45 },
  { id: "weekly_attacks", type: "attacks", goal: 100, coins: 650, crystals: 55 },
  { id: "weekly_wins", type: "wins", goal: 5, coins: 800, crystals: 75 },
]);

export const SERVER_ACHIEVEMENTS = Object.freeze([
  { id: "a01", type: "rankedWins", goal: 100, coins: 1200, crystals: 120 },
  { id: "a02", type: "rating", goal: 2500, coins: 1800, crystals: 180 },
  { id: "a03", type: "streak", goal: 10, coins: 900, crystals: 90 },
  { id: "a04", type: "royaleWins", goal: 50, coins: 900, crystals: 90 },
  { id: "a05", type: "teamWins", goal: 100, coins: 850, crystals: 85 },
  { id: "a06", type: "raidWins", goal: 50, coins: 1000, crystals: 110 },
  { id: "a07", type: "raidWins", goal: 100, coins: 1300, crystals: 130 },
  { id: "a08", type: "kills", goal: 1000, coins: 800, crystals: 80 },
  { id: "a09", type: "heroMostMatches", goal: 200, coins: 800, crystals: 80 },
  { id: "a10", type: "owned", goal: 100, coins: 1000, crystals: 100 },
  { id: "a11", type: "owned", goal: 201, coins: 2000, crystals: 250 },
  { id: "a12", type: "skins", goal: 100, coins: 1100, crystals: 120 },
  { id: "a13", type: "wins", goal: 200, coins: 650, crystals: 65 },
  { id: "a14", type: "royaleWins", goal: 100, coins: 700, crystals: 70 },
  { id: "a15", type: "kills", goal: 10000, coins: 1200, crystals: 120 },
  { id: "a16", type: "combo", goal: 100, coins: 900, crystals: 90 },
  { id: "a17", type: "wins", goal: 1000, coins: 3000, crystals: 300 },
  { id: "a18", type: "teamWins", goal: 250, coins: 1000, crystals: 100 },
  { id: "a19", type: "tournamentWins", goal: 50, coins: 1000, crystals: 100 },
  { id: "a20", type: "stages", goal: 30, coins: 150, crystals: 15 },
  { id: "a21", type: "wins", goal: 500, coins: 2000, crystals: 200 },
  { id: "a22", type: "tournamentWins", goal: 100, coins: 1000, crystals: 100 },
  { id: "a23", type: "rankedWins", goal: 500, coins: 1000, crystals: 100 },
  { id: "a24", type: "summons", goal: 100, coins: 800, crystals: 80 },
  { id: "a25", type: "playHours", goal: 50, coins: 900, crystals: 90 },
  { id: "a26", type: "matches", goal: 1000, coins: 2500, crystals: 250 },
  { id: "a27", type: "heroLevel", goal: 30, coins: 1200, crystals: 120 },
  { id: "a28", type: "uniqueHeroes", goal: 100, coins: 1800, crystals: 180 },
  { id: "a29", type: "allAchievements", goal: 20, coins: 1600, crystals: 160 },
  { id: "a30", type: "allAchievements", goal: 29, coins: 5000, crystals: 500 },
]);

/** Compute campaign stage rewards identically to the client display formula. */
export function serverStageReward(stageIndex, firstClear) {
  const stageNum = Math.max(1, Math.min(MAX_SERVER_STAGE, Math.floor(Number(stageIndex) || 1)));
  const k = Math.min(stageNum, 150);
  const boss = stageNum % 10 === 0;
  const multiplier = (firstClear ? 1 : 0.5) * (boss ? 2 : 1);
  return {
    coins: Math.round((60 + k * 20) * multiplier),
    cry: Math.round((35 + k * 5) * multiplier),
    boss,
  };
}

/** Compute hero mastery level from cumulative hero XP (max level 150). */
export function serverHeroLevel(xpValue) {
  let xp = Math.max(0, Number(xpValue) || 0);
  let level = 1;
  let need = 100;
  while (level < 150 && xp >= need) {
    xp -= need;
    level++;
    need = 100 + level * 45;
  }
  return level;
}

function moscowDateParts(ts = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Moscow",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(ts));
    const map = Object.fromEntries(parts.map((x) => [x.type, x.value]));
    if (map.year && map.month && map.day) return map;
  } catch {}
  const d = new Date(ts + 3 * 3600 * 1000);
  return {
    year: String(d.getUTCFullYear()),
    month: String(d.getUTCMonth() + 1).padStart(2, "0"),
    day: String(d.getUTCDate()).padStart(2, "0"),
  };
}

export function serverMoscowDayKey(ts = Date.now()) {
  const p = moscowDateParts(ts);
  return `${p.year}-${p.month}-${p.day}`;
}

export function serverMoscowWeekKey(ts = Date.now()) {
  const p = moscowDateParts(ts);
  const d = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)));
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

function plainObj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

export function ensureServerDailyWeeklyReset(profile, now = Date.now()) {
  const resetAt = Number(profile.dailyResetAt) || 0;
  if (!Number.isFinite(resetAt) || resetAt <= 0) {
    profile.dailyResetAt = now;
    profile.dailyDate = profile.dailyDate || serverMoscowDayKey(now);
    profile.dailyProgress = {
      kills: Math.max(0, Math.floor(Number(profile.dailyProgress?.kills) || 0)),
      attacks: Math.max(0, Math.floor(Number(profile.dailyProgress?.attacks) || 0)),
      matches: Math.max(0, Math.floor(Number(profile.dailyProgress?.matches) || 0)),
    };
    profile.dailyClaimed = plainObj(profile.dailyClaimed);
  } else if (now - resetAt >= 86_400_000) {
    profile.dailyResetAt = now;
    profile.dailyDate = serverMoscowDayKey(now);
    profile.dailyKills = 0;
    profile.dailyProgress = { kills: 0, attacks: 0, matches: 0 };
    profile.dailyClaimed = {};
  } else {
    profile.dailyProgress = plainObj(profile.dailyProgress);
    profile.dailyClaimed = plainObj(profile.dailyClaimed);
  }

  const weekKey = serverMoscowWeekKey(now);
  if (profile.weeklyDate !== weekKey) {
    profile.weeklyDate = weekKey;
    profile.weeklyProgress = { kills: 0, attacks: 0, matches: 0, wins: 0 };
    profile.weeklyClaimed = {};
  } else {
    profile.weeklyProgress = plainObj(profile.weeklyProgress);
    profile.weeklyClaimed = plainObj(profile.weeklyClaimed);
  }
}

function serverTaskValue(profile, type, achievementId = "", heroCount = 201) {
  const modeWins = plainObj(profile.modeWins);
  const heroProgress = plainObj(profile.heroProgress);
  const heroStats = plainObj(profile.heroStats);
  const claimed = plainObj(profile.achievementClaimed);
  const owned = Array.isArray(profile.owned) ? profile.owned : [];
  const skins = Array.isArray(profile.skinOwned) ? profile.skinOwned : [];
  const cleared = plainObj(profile.cleared);

  const table = {
    wins: Math.max(Number(profile.wins) || 0, Number(profile.onlineWins) || 0),
    kills: Math.max(0, Number(profile.kills) || 0),
    attacks: Math.max(0, Number(profile.attacks) || 0),
    matches: Math.max(Number(profile.matches) || 0, Number(profile.onlineMatches) || 0),
    rating: Math.max(0, Number(profile.rating) || 0),
    rankedWins: Number(modeWins.ranked) || 0,
    teamWins: Number(modeWins.team) || 0,
    royaleWins: Number(modeWins.royale) || 0,
    raidWins: Number(modeWins.raid) || 0,
    tournamentWins: Number(modeWins.tournament) || 0,
    owned: owned.length,
    summons: Math.max(0, Number(profile.summons) || 0),
    streak: Math.max(0, Number(profile.bestWinStreak) || 0),
    combo: Math.max(0, Number(profile.comboBest) || 0),
    skins: skins.length,
    stages: Object.keys(cleared).length,
    playHours: Math.floor((Number(profile.playSeconds) || 0) / 3600),
    heroLevel: Math.max(1, ...Object.keys(heroProgress).map((id) => serverHeroLevel(heroProgress[id]?.xp))),
    uniqueHeroes: Object.keys(heroStats).length,
    heroMostMatches: Math.max(0, ...Object.values(heroStats).map((x) => Number(x?.matches) || 0)),
    allAchievements: Object.keys(claimed).filter((k) => /^a\d+$/.test(k) && k !== "a30" && k !== achievementId).length,
  };
  if (achievementId === "a11" && type === "owned") return owned.length >= heroCount ? 201 : owned.length;
  return table[type] || 0;
}

/**
 * Evaluate completed daily/weekly tasks and achievements on the server profile,
 * granting coin/crystal/XP rewards at most once and recording transactions.
 */
export function evaluateServerAchievementsAndTasks(profile, now = Date.now(), recordTx = null, heroCount = 201) {
  ensureServerDailyWeeklyReset(profile, now);
  profile.coins = Math.max(0, Math.floor(Number(profile.coins) || 0));
  profile.crystals = Math.max(0, Math.floor(Number(profile.crystals) || 0));
  profile.accountXp = Math.max(0, Math.floor(Number(profile.accountXp) || 0));
  profile.achievementClaimed = plainObj(profile.achievementClaimed);

  const rewardTasks = [
    ...SERVER_DAILY_TASKS.map((t) => ({ ...t, kind: "daily_task", progress: profile.dailyProgress, claimed: profile.dailyClaimed })),
    ...SERVER_WEEKLY_TASKS.map((t) => ({ ...t, kind: "weekly_task", progress: profile.weeklyProgress, claimed: profile.weeklyClaimed })),
  ];

  for (const t of rewardTasks) {
    if (t.claimed[t.id]) continue;
    if ((Number(t.progress[t.type]) || 0) < t.goal) continue;
    t.claimed[t.id] = 1;
    profile.coins += t.coins;
    profile.crystals += t.crystals;
    profile.accountXp += 100;
    if (typeof recordTx === "function") {
      recordTx(t.kind, "coins", t.coins, profile.coins, { taskId: t.id });
      recordTx(t.kind, "crystals", t.crystals, profile.crystals, { taskId: t.id });
    }
  }

  for (let pass = 0; pass < 3; pass++) {
    let unlockedInPass = false;
    for (const a of SERVER_ACHIEVEMENTS) {
      if (profile.achievementClaimed[a.id]) continue;
      if (serverTaskValue(profile, a.type, a.id, heroCount) < a.goal) continue;
      profile.achievementClaimed[a.id] = 1;
      profile.coins += a.coins;
      profile.crystals += a.crystals;
      profile.accountXp += 50;
      unlockedInPass = true;
      if (typeof recordTx === "function") {
        recordTx("achievement", "coins", a.coins, profile.coins, { achievementId: a.id });
        recordTx("achievement", "crystals", a.crystals, profile.crystals, { achievementId: a.id });
      }
    }
    if (!unlockedInPass) break;
  }

  refreshServerTitles(profile);
}

/** Keep unlocked non-beta titles aligned with verified server profile stats. */
export function refreshServerTitles(profile) {
  const existing = Array.isArray(profile.unlockedTitles) ? profile.unlockedTitles : [];
  const next = new Set(existing.filter((x) => typeof x === "string" && x.length > 0));
  const modeWins = plainObj(profile.modeWins);
  const checks = [
    ["pioneer", (Number(profile.onlineMatches) || 0) >= 1],
    ["legend", (Number(profile.rating) || 0) >= 2000],
    ["champion", (Number(profile.onlineWins) || 0) >= 100],
    ["conqueror", (Number(profile.kills) || 0) >= 1000],
    ["arena", (Number(profile.onlineMatches) || 0) >= 500],
    ["boss", (Number(modeWins.raid) || 0) + (Number(modeWins.survival) || 0) >= 100],
    ["veteran", (Number(profile.playSeconds) || 0) >= 36000],
    ["chosen", (Array.isArray(profile.owned) ? profile.owned.length : 0) >= 201],
    ["absolute", SERVER_ACHIEVEMENTS.every((a) => profile.achievementClaimed?.[a.id])],
  ];
  for (const [id, ok] of checks) {
    if (ok) next.add(id);
  }
  profile.unlockedTitles = [...next];
  if (profile.activeTitle && !next.has(profile.activeTitle)) {
    profile.activeTitle = "";
  }
}

/**
 * Validate and settle a non-ranked battle (campaign stage or solo/co-op mode)
 * strictly on the server, enforcing progression gates and anti-spam cooldown.
 */
export function applyServerBattleProgression(profile, input, heroRarityMap, now = Date.now(), recordTx = null) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, status: 400, error: "Invalid progression payload" };
  }

  const type = String(input.type || "");
  if (!Object.prototype.hasOwnProperty.call(SERVER_MODE_REWARDS, type)) {
    return { ok: false, status: 400, error: "Unsupported progression mode" };
  }

  const lastAt = Number(profile._lastBattleSettledAt) || 0;
  if (lastAt > 0 && now - lastAt < MIN_PVE_SETTLE_MS) {
    return { ok: false, status: 429, error: "Battle settlement cooldown active", code: "BATTLE_COOLDOWN" };
  }

  const win = input.win === true;
  const currentStage = Math.max(1, Math.min(MAX_SERVER_STAGE, Math.floor(Number(profile.stage) || 1)));
  let stageIndex = currentStage;
  if (type === "stage") {
    const parsedStage = Number(input.stageIndex);
    if (!Number.isInteger(parsedStage) || parsedStage < 1 || parsedStage > MAX_SERVER_STAGE) {
      return { ok: false, status: 400, error: "Invalid campaign stage" };
    }
    if (parsedStage > currentStage) {
      return { ok: false, status: 403, error: "Campaign stage is locked", code: "STAGE_LOCKED" };
    }
    stageIndex = parsedStage;
  }

  profile.owned = Array.isArray(profile.owned) ? profile.owned : ["kael", "vega", "dorn"];
  profile.cleared = plainObj(profile.cleared);
  profile.heroProgress = plainObj(profile.heroProgress);
  profile.heroStats = plainObj(profile.heroStats);
  profile.modeStats = plainObj(profile.modeStats);
  profile.modeWins = plainObj(profile.modeWins);
  profile.coins = Math.max(0, Math.floor(Number(profile.coins) || 0));
  profile.crystals = Math.max(0, Math.floor(Number(profile.crystals) || 0));
  profile.accountXp = Math.max(0, Math.floor(Number(profile.accountXp) || 0));

  ensureServerDailyWeeklyReset(profile, now);

  const kills = Math.max(0, Math.min(30, Math.floor(Number(input.kills) || 0)));
  const attacks = Math.max(0, Math.min(300, Math.floor(Number(input.attacks) || 0)));
  const comboBest = Math.max(0, Math.min(500, Math.floor(Number(input.comboBest) || 0)));
  const durationSec = Math.max(1, Math.min(300, Math.floor(Number(input.durationSec) || 1)));

  const ownedSet = new Set(profile.owned);
  const rawHeroIds = Array.isArray(input.heroIds) ? input.heroIds : [];
  let heroIds = [...new Set(rawHeroIds.map((x) => String(x || "")).filter((id) => ownedSet.has(id) && Object.prototype.hasOwnProperty.call(heroRarityMap, id)))].slice(0, 3);
  if (!heroIds.length && Array.isArray(profile.team)) {
    heroIds = [...new Set(profile.team.map((x) => String(x || "")).filter((id) => ownedSet.has(id) && Object.prototype.hasOwnProperty.call(heroRarityMap, id)))].slice(0, 3);
  }

  let rewardCoins = 0;
  let rewardCry = 0;
  if (win) {
    if (type === "stage") {
      const firstClear = !profile.cleared[stageIndex];
      const sr = serverStageReward(stageIndex, firstClear);
      rewardCoins = sr.coins;
      rewardCry = sr.cry;
      profile.cleared[stageIndex] = 1;
      if (stageIndex === currentStage) {
        profile.stage = Math.min(MAX_SERVER_STAGE, currentStage + 1);
      }
    } else {
      const mr = SERVER_MODE_REWARDS[type];
      rewardCoins = mr.coins;
      rewardCry = mr.cry;
    }
  } else if (type === "stage") {
    profile.stage = currentStage;
  }

  if (type !== "stage") {
    profile.modeStats[type] = (Number(profile.modeStats[type]) || 0) + 1;
    if (win) profile.modeWins[type] = (Number(profile.modeWins[type]) || 0) + 1;
  }
  if (type === "tournament") {
    const pts = Number(profile.tournamentPoints) || 0;
    profile.tournamentPoints = Math.max(0, win ? pts + 100 : pts - 35);
    if (win) profile.tournamentWins = (Number(profile.tournamentWins) || 0) + 1;
    else profile.tournamentLosses = (Number(profile.tournamentLosses) || 0) + 1;
  }

  if (input.online === true && type !== "stage") {
    profile.onlineMatches = (Number(profile.onlineMatches) || 0) + 1;
    if (win) profile.onlineWins = (Number(profile.onlineWins) || 0) + 1;
    else profile.onlineLosses = (Number(profile.onlineLosses) || 0) + 1;
  }

  profile.matches = Math.max(0, Math.floor(Number(profile.matches) || 0)) + 1;
  profile.kills = Math.max(0, Math.floor(Number(profile.kills) || 0)) + kills;
  profile.attacks = Math.max(0, Math.floor(Number(profile.attacks) || 0)) + attacks;
  profile.comboBest = Math.max(Math.max(0, Number(profile.comboBest) || 0), comboBest);
  profile.playSeconds = Math.max(0, Math.floor(Number(profile.playSeconds) || 0)) + durationSec;

  if (win) {
    profile.wins = Math.max(0, Math.floor(Number(profile.wins) || 0)) + 1;
    profile.currentWinStreak = Math.max(0, Math.floor(Number(profile.currentWinStreak) || 0)) + 1;
    profile.bestWinStreak = Math.max(Math.max(0, Number(profile.bestWinStreak) || 0), profile.currentWinStreak);
    const prevFastest = Number(profile.fastestWinSeconds) || 0;
    if (!prevFastest || durationSec < prevFastest) profile.fastestWinSeconds = durationSec;
  } else {
    profile.losses = Math.max(0, Math.floor(Number(profile.losses) || 0)) + 1;
    profile.currentWinStreak = 0;
  }

  profile.dailyProgress.kills = (Number(profile.dailyProgress.kills) || 0) + kills;
  profile.dailyKills = profile.dailyProgress.kills;
  profile.dailyProgress.attacks = (Number(profile.dailyProgress.attacks) || 0) + attacks;
  profile.dailyProgress.matches = (Number(profile.dailyProgress.matches) || 0) + 1;

  profile.weeklyProgress.kills = (Number(profile.weeklyProgress.kills) || 0) + kills;
  profile.weeklyProgress.attacks = (Number(profile.weeklyProgress.attacks) || 0) + attacks;
  profile.weeklyProgress.matches = (Number(profile.weeklyProgress.matches) || 0) + 1;
  if (win) profile.weeklyProgress.wins = (Number(profile.weeklyProgress.wins) || 0) + 1;

  const xpBase = SERVER_MODE_REWARDS[type].xpBase;
  const battleXp = win ? xpBase : Math.round(xpBase * 0.35);
  const activityXp = kills * 5 + attacks + 20 + (win ? 30 : 0);
  profile.accountXp += battleXp + activityXp;

  for (const heroId of heroIds) {
    const hs = plainObj(profile.heroStats[heroId]);
    hs.matches = (Number(hs.matches) || 0) + 1;
    if (win) hs.wins = (Number(hs.wins) || 0) + 1;
    profile.heroStats[heroId] = hs;

    const hp = plainObj(profile.heroProgress[heroId]);
    hp.xp = Math.max(0, Math.floor(Number(hp.xp) || 0));
    hp.skillPoints = Math.max(0, Math.floor(Number(hp.skillPoints) || 0));
    const beforeLv = serverHeroLevel(hp.xp);
    hp.xp += battleXp;
    const gained = Math.max(0, serverHeroLevel(hp.xp) - beforeLv);
    hp.skillPoints += gained;
    profile.heroProgress[heroId] = hp;
  }

  if (rewardCoins > 0) {
    profile.coins += rewardCoins;
    if (typeof recordTx === "function") {
      recordTx("battle_reward", "coins", rewardCoins, profile.coins, { type, stageIndex: type === "stage" ? stageIndex : undefined });
    }
  }
  if (rewardCry > 0) {
    profile.crystals += rewardCry;
    if (typeof recordTx === "function") {
      recordTx("battle_reward", "crystals", rewardCry, profile.crystals, { type, stageIndex: type === "stage" ? stageIndex : undefined });
    }
  }

  const modeLabels = {
    stage: `Этап ${stageIndex}`,
    team: "Командный бой",
    survival: "Выживание · 5 волн",
    royale: "Королевская битва",
    raid: "Рейд на босса",
    tournament: "Турнир · 3 раунда",
  };
  const hist = Array.isArray(profile.matchHistory) ? profile.matchHistory : [];
  hist.unshift({
    ts: now,
    type,
    modeName: modeLabels[type] || modeLabels.stage,
    result: win ? "win" : "loss",
    ratingDelta: 0,
    ratingAfter: Math.max(0, Math.floor(Number(profile.rating) || 0)),
    duration: durationSec,
    coins: rewardCoins,
    crystals: rewardCry,
  });
  profile.matchHistory = hist.slice(0, 30);
  profile._lastBattleSettledAt = now;

  evaluateServerAchievementsAndTasks(profile, now, recordTx, Object.keys(heroRarityMap).length);
  return { ok: true, rewardCoins, rewardCry, battleXp, profile };
}

/**
 * Sanitize and persist non-economic squad loadout and local user preferences
 * onto the server profile without allowing any currency/inventory tampering.
 */
export function applyServerLoadoutUpdate(profile, body, heroRarityMap, now = Date.now()) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, status: 400, error: "Invalid loadout payload" };
  }

  profile.owned = Array.isArray(profile.owned) ? profile.owned : ["kael", "vega", "dorn"];
  const ownedSet = new Set(profile.owned);

  if (Array.isArray(body.team)) {
    const seen = new Set();
    const nextTeam = [0, 1, 2].map((i) => {
      const id = body.team[i];
      if (!id || typeof id !== "string" || seen.has(id)) return null;
      if (!ownedSet.has(id) || !Object.prototype.hasOwnProperty.call(heroRarityMap, id)) return null;
      seen.add(id);
      return id;
    });
    if (!nextTeam.some(Boolean) && profile.owned.length) {
      const firstValid = profile.owned.find((id) => Object.prototype.hasOwnProperty.call(heroRarityMap, id));
      if (firstValid) nextTeam[0] = firstValid;
    }
    profile.team = nextTeam;
  }

  if (typeof body.unequipSkinCharId === "string" && Object.prototype.hasOwnProperty.call(heroRarityMap, body.unequipSkinCharId)) {
    profile.skinEquipped = plainObj(profile.skinEquipped);
    delete profile.skinEquipped[body.unequipSkinCharId];
  }

  refreshServerTitles(profile);
  if (typeof body.activeTitle === "string") {
    const titleId = body.activeTitle.slice(0, 48);
    if (titleId === "" || (Array.isArray(profile.unlockedTitles) && profile.unlockedTitles.includes(titleId))) {
      profile.activeTitle = titleId;
    }
  }

  if (body.control === "pc" || body.control === "touch" || body.control === null) {
    profile.control = body.control;
  }
  if (body.camMode === "tactical" || body.camMode === "third") {
    profile.camMode = body.camMode;
  }
  if (body.gfxQuality === "" || body.gfxQuality === "low" || body.gfxQuality === "med" || body.gfxQuality === "high") {
    profile.gfxQuality = body.gfxQuality;
  }
  if (Number.isFinite(Number(body.musicVol))) profile.musicVol = Math.max(0, Math.min(1, Number(body.musicVol)));
  if (Number.isFinite(Number(body.sfxVol))) profile.sfxVol = Math.max(0, Math.min(1, Number(body.sfxVol)));
  if (Number.isFinite(Number(body.sensM))) profile.sensM = Math.max(0.2, Math.min(3, Number(body.sensM)));
  if (Number.isFinite(Number(body.sensT))) profile.sensT = Math.max(0.2, Math.min(3, Number(body.sensT)));
  if (typeof body.muted === "boolean") profile.muted = body.muted;
  if (typeof body.invertY === "boolean") profile.invertY = body.invertY;

  if (body.privacy && typeof body.privacy === "object" && !Array.isArray(body.privacy)) {
    const p = body.privacy;
    profile.privacy = {
      partyInvites: ["all", "friends", "clan", "none"].includes(p.partyInvites) ? p.partyInvites : (profile.privacy?.partyInvites || "all"),
      clanInvites: ["all", "friends", "none"].includes(p.clanInvites) ? p.clanInvites : (profile.privacy?.clanInvites || "all"),
      battleInvites: ["all", "friends", "clan", "none"].includes(p.battleInvites) ? p.battleInvites : (profile.privacy?.battleInvites || "all"),
      friendRequests: ["all", "none"].includes(p.friendRequests) ? p.friendRequests : (profile.privacy?.friendRequests || "all"),
      profileView: ["all", "friends", "clan", "none"].includes(p.profileView) ? p.profileView : (profile.privacy?.profileView || "all"),
    };
  }

  if (body.tutorialSeen && typeof body.tutorialSeen === "object" && !Array.isArray(body.tutorialSeen)) {
    const seen = plainObj(profile.tutorialSeen);
    const entries = Object.entries(body.tutorialSeen).slice(0, 24);
    for (const [k, v] of entries) {
      if (/^[a-z0-9_-]{1,32}$/i.test(k) && v === true) seen[k] = true;
    }
    profile.tutorialSeen = seen;
  }

  profile._lastLoadoutUpdatedAt = now;
  return { ok: true, profile };
}
