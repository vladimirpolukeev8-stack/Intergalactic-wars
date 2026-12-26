/**
 * Server-authoritative Meteor subscriptions (weekly / monthly daily rewards)
 * and clan member capacity upgrades.
 */

const TELEGRAM_ID_RE = /^[0-9]{1,24}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

export const CLAN_BASE_MEMBER_LIMIT = 50;
export const CLAN_MAX_MEMBER_LIMIT = 200;

export const METEOR_SUBSCRIPTION_PLANS = Object.freeze({
  weekly_pass: Object.freeze({
    id: "weekly_pass",
    name: "Звёздный Пропуск · 7 дней",
    days: 7,
    costMeteors: 75,
    instantCoins: 2000,
    instantCrystals: 500,
    dailyCoins: 500,
    dailyCrystals: 125,
    dailyMeteors: 10,
  }),
  monthly_pass: Object.freeze({
    id: "monthly_pass",
    name: "Галактический Премиум · 30 дней",
    days: 30,
    costMeteors: 250,
    instantCoins: 8000,
    instantCrystals: 2000,
    dailyCoins: 1000,
    dailyCrystals: 500,
    dailyMeteors: 10,
  }),
});

export const CLAN_CAPACITY_PACKS = Object.freeze({
  clan_slots_5: Object.freeze({ id: "clan_slots_5", slots: 5, costMeteors: 25, label: "+5 мест" }),
  clan_slots_10: Object.freeze({ id: "clan_slots_10", slots: 10, costMeteors: 45, label: "+10 мест" }),
  clan_slots_25: Object.freeze({ id: "clan_slots_25", slots: 25, costMeteors: 100, label: "+25 мест" }),
});

function requireStorage(storage) {
  if (!storage?.sql || typeof storage.sql.exec !== "function") {
    throw new TypeError("Durable Object SQL storage is required");
  }
}

export function currentSubscriptionDayKey(ts = Date.now()) {
  const safeTs = Number.isSafeInteger(Number(ts)) && Number(ts) > 0 ? Number(ts) : Date.now();
  return new Date(safeTs + MSK_OFFSET_MS).toISOString().slice(0, 10);
}

export function findSubscriptionPlan(planId) {
  const id = String(planId ?? "");
  return Object.prototype.hasOwnProperty.call(METEOR_SUBSCRIPTION_PLANS, id)
    ? METEOR_SUBSCRIPTION_PLANS[id]
    : null;
}

export function findClanCapacityPack(packId) {
  const id = String(packId ?? "");
  return Object.prototype.hasOwnProperty.call(CLAN_CAPACITY_PACKS, id)
    ? CLAN_CAPACITY_PACKS[id]
    : null;
}

export function initializeMeteorPerksStorage(storage) {
  requireStorage(storage);
  storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS meteor_subscriptions (" +
    "telegram_id TEXT NOT NULL, " +
    "plan_id TEXT NOT NULL, " +
    "days_total INTEGER NOT NULL DEFAULT 0, " +
    "days_claimed INTEGER NOT NULL DEFAULT 0, " +
    "last_claim_day TEXT NOT NULL DEFAULT '', " +
    "purchased_at INTEGER NOT NULL, " +
    "expires_at INTEGER NOT NULL, " +
    "updated_at INTEGER NOT NULL, " +
    "PRIMARY KEY(telegram_id,plan_id));"
  );
  try {
    storage.sql.exec("ALTER TABLE clans ADD COLUMN member_limit INTEGER NOT NULL DEFAULT 50");
  } catch {}
}

function readWalletBalance(storage, telegramId, now) {
  storage.sql.exec(
    "INSERT OR IGNORE INTO meteor_wallets (telegram_id,balance,updated_at) VALUES (?,0,?)",
    telegramId, now
  );
  const row = storage.sql.exec(
    "SELECT balance FROM meteor_wallets WHERE telegram_id=?",
    telegramId
  ).toArray()[0];
  return Math.max(0, Math.floor(Number(row?.balance) || 0));
}

function parseProfileObject(row) {
  let profile = null;
  if (row) {
    try {
      profile = JSON.parse(row.data_json || "{}");
    } catch {
      profile = null;
    }
  }
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    return null;
  }
  return profile;
}

function isRowActive(row, now) {
  if (!row) return false;
  const daysTotal = Math.max(0, Math.floor(Number(row.days_total) || 0));
  const daysClaimed = Math.max(0, Math.floor(Number(row.days_claimed) || 0));
  const expiresAt = Math.max(0, Number(row.expires_at) || 0);
  return daysClaimed < daysTotal && now <= expiresAt;
}

export function readMeteorSubscriptionsSnapshot(storage, telegramId, now = Date.now()) {
  requireStorage(storage);
  const id = String(telegramId ?? "");
  if (!TELEGRAM_ID_RE.test(id) || !Number.isSafeInteger(now) || now <= 0) {
    throw new TypeError("Invalid subscription query");
  }
  const today = currentSubscriptionDayKey(now);
  const rows = storage.sql.exec(
    "SELECT plan_id,days_total,days_claimed,last_claim_day,purchased_at,expires_at,updated_at FROM meteor_subscriptions WHERE telegram_id=?",
    id
  ).toArray();
  const byPlan = new Map(rows.map((r) => [String(r.plan_id), r]));

  return Object.values(METEOR_SUBSCRIPTION_PLANS).map((plan) => {
    const row = byPlan.get(plan.id) || null;
    const daysTotal = Math.max(0, Math.floor(Number(row?.days_total) || 0));
    const daysClaimed = Math.max(0, Math.floor(Number(row?.days_claimed) || 0));
    const lastClaimDay = String(row?.last_claim_day || "");
    const expiresAt = Math.max(0, Number(row?.expires_at) || 0);
    const active = isRowActive(row, now);
    const canClaimToday = active && lastClaimDay !== today;
    const daysRemaining = active ? Math.max(0, daysTotal - daysClaimed) : 0;
    return {
      planId: plan.id,
      name: plan.name,
      days: plan.days,
      costMeteors: plan.costMeteors,
      instantCoins: plan.instantCoins,
      instantCrystals: plan.instantCrystals,
      dailyCoins: plan.dailyCoins,
      dailyCrystals: plan.dailyCrystals,
      dailyMeteors: plan.dailyMeteors,
      active,
      canClaimToday,
      claimedToday: active && lastClaimDay === today,
      daysTotal,
      daysClaimed,
      daysRemaining,
      lastClaimDay,
      expiresAt,
      todayKey: today,
    };
  });
}

export function buyMeteorSubscription(storage, { telegramId, planId, now = Date.now(), recordEconomy } = {}) {
  requireStorage(storage);
  const userId = String(telegramId ?? "");
  const plan = findSubscriptionPlan(planId);
  if (!TELEGRAM_ID_RE.test(userId) || !Number.isSafeInteger(now) || now <= 0) {
    return { ok: false, status: 400, error: "Invalid subscription purchase request" };
  }
  if (!plan) {
    return { ok: false, status: 400, error: "Неизвестный тариф подписки" };
  }

  return storage.transactionSync(() => {
    const profileRow = storage.sql.exec(
      "SELECT data_json FROM profiles WHERE telegram_id=?",
      userId
    ).toArray()[0];
    const profile = parseProfileObject(profileRow);
    if (!profile) {
      return { ok: false, status: 409, error: "Профиль не инициализирован" };
    }

    const balance = readWalletBalance(storage, userId, now);
    if (balance < plan.costMeteors) {
      return {
        ok: false,
        status: 409,
        code: "INSUFFICIENT_METEORS",
        error: "Недостаточно Метеоров. Нужно " + plan.costMeteors + ", доступно " + balance + ".",
      };
    }

    const nextBalance = balance - plan.costMeteors;
    storage.sql.exec(
      "UPDATE meteor_wallets SET balance=?,updated_at=? WHERE telegram_id=?",
      nextBalance, now, userId
    );
    const txId = crypto.randomUUID();
    storage.sql.exec(
      "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
      txId, userId, "subscription_purchase", -plan.costMeteors, nextBalance, "completed",
      "meteor_subscription", txId, now, JSON.stringify({ planId: plan.id, days: plan.days })
    );

    const existing = storage.sql.exec(
      "SELECT days_total,days_claimed,last_claim_day,purchased_at,expires_at FROM meteor_subscriptions WHERE telegram_id=? AND plan_id=?",
      userId, plan.id
    ).toArray()[0];

    let daysTotal = plan.days;
    let daysClaimed = 0;
    let lastClaimDay = "";
    let purchasedAt = now;
    let expiresAt = now + plan.days * DAY_MS;

    if (isRowActive(existing, now)) {
      daysTotal = Math.max(0, Math.floor(Number(existing.days_total) || 0)) + plan.days;
      daysClaimed = Math.max(0, Math.floor(Number(existing.days_claimed) || 0));
      lastClaimDay = String(existing.last_claim_day || "");
      purchasedAt = Number(existing.purchased_at) || now;
      expiresAt = Math.max(now, Number(existing.expires_at) || now) + plan.days * DAY_MS;
    }

    storage.sql.exec(
      "INSERT INTO meteor_subscriptions (telegram_id,plan_id,days_total,days_claimed,last_claim_day,purchased_at,expires_at,updated_at) " +
      "VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(telegram_id,plan_id) DO UPDATE SET " +
      "days_total=excluded.days_total,days_claimed=excluded.days_claimed,last_claim_day=excluded.last_claim_day," +
      "purchased_at=excluded.purchased_at,expires_at=excluded.expires_at,updated_at=excluded.updated_at",
      userId, plan.id, daysTotal, daysClaimed, lastClaimDay, purchasedAt, expiresAt, now
    );

    profile.coins = Math.max(0, Math.floor(Number(profile.coins) || 0)) + plan.instantCoins;
    profile.crystals = Math.max(0, Math.floor(Number(profile.crystals) || 0)) + plan.instantCrystals;
    if (typeof recordEconomy === "function") {
      if (plan.instantCoins > 0) {
        recordEconomy("meteor_subscription_bonus", "coins", plan.instantCoins, profile.coins, { planId: plan.id });
      }
      if (plan.instantCrystals > 0) {
        recordEconomy("meteor_subscription_bonus", "crystals", plan.instantCrystals, profile.crystals, { planId: plan.id });
      }
    }
    storage.sql.exec(
      "UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?",
      JSON.stringify(profile), now, userId
    );

    return {
      ok: true,
      status: 200,
      planId: plan.id,
      balance: nextBalance,
      instantCoins: plan.instantCoins,
      instantCrystals: plan.instantCrystals,
      profile,
      updatedAt: now,
      subscriptions: readMeteorSubscriptionsSnapshot(storage, userId, now),
    };
  });
}

export function claimMeteorSubscriptionDaily(storage, { telegramId, planId = "", now = Date.now(), recordEconomy } = {}) {
  requireStorage(storage);
  const userId = String(telegramId ?? "");
  const requestedPlanId = String(planId ?? "");
  if (!TELEGRAM_ID_RE.test(userId) || !Number.isSafeInteger(now) || now <= 0) {
    return { ok: false, status: 400, error: "Invalid subscription claim request" };
  }
  if (requestedPlanId && !findSubscriptionPlan(requestedPlanId)) {
    return { ok: false, status: 400, error: "Неизвестный тариф подписки" };
  }

  return storage.transactionSync(() => {
    const profileRow = storage.sql.exec(
      "SELECT data_json FROM profiles WHERE telegram_id=?",
      userId
    ).toArray()[0];
    const profile = parseProfileObject(profileRow);
    if (!profile) {
      return { ok: false, status: 409, error: "Профиль не инициализирован" };
    }

    const today = currentSubscriptionDayKey(now);
    const rows = storage.sql.exec(
      "SELECT plan_id,days_total,days_claimed,last_claim_day,purchased_at,expires_at FROM meteor_subscriptions WHERE telegram_id=?",
      userId
    ).toArray();

    let coinsAdded = 0;
    let crystalsAdded = 0;
    let meteorsAdded = 0;
    const claimedPlans = [];

    for (const row of rows) {
      const id = String(row.plan_id || "");
      if (requestedPlanId && id !== requestedPlanId) continue;
      const plan = findSubscriptionPlan(id);
      if (!plan || !isRowActive(row, now)) continue;
      if (String(row.last_claim_day || "") === today) continue;

      const nextClaimed = Math.max(0, Math.floor(Number(row.days_claimed) || 0)) + 1;
      storage.sql.exec(
        "UPDATE meteor_subscriptions SET days_claimed=?,last_claim_day=?,updated_at=? WHERE telegram_id=? AND plan_id=?",
        nextClaimed, today, now, userId, id
      );
      coinsAdded += plan.dailyCoins;
      crystalsAdded += plan.dailyCrystals;
      meteorsAdded += plan.dailyMeteors;
      claimedPlans.push({
        planId: id,
        day: nextClaimed,
        daysTotal: Math.max(0, Math.floor(Number(row.days_total) || 0)),
        coins: plan.dailyCoins,
        crystals: plan.dailyCrystals,
        meteors: plan.dailyMeteors,
      });
    }

    if (!claimedPlans.length) {
      return {
        ok: false,
        status: 409,
        code: "NOTHING_TO_CLAIM",
        error: "Нет доступной ежедневной награды по подписке (либо сегодня уже получена, либо подписка не активна).",
      };
    }

    profile.coins = Math.max(0, Math.floor(Number(profile.coins) || 0)) + coinsAdded;
    profile.crystals = Math.max(0, Math.floor(Number(profile.crystals) || 0)) + crystalsAdded;
    if (typeof recordEconomy === "function") {
      if (coinsAdded > 0) {
        recordEconomy("meteor_subscription_daily", "coins", coinsAdded, profile.coins, { today, plans: claimedPlans });
      }
      if (crystalsAdded > 0) {
        recordEconomy("meteor_subscription_daily", "crystals", crystalsAdded, profile.crystals, { today, plans: claimedPlans });
      }
    }
    let balance = readWalletBalance(storage, userId, now);
    if (meteorsAdded > 0) {
      balance += meteorsAdded;
      storage.sql.exec("UPDATE meteor_wallets SET balance=?,updated_at=? WHERE telegram_id=?", balance, now, userId);
      const txId = crypto.randomUUID();
      storage.sql.exec(
        "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
        txId, userId, "subscription_daily", meteorsAdded, balance, "completed",
        "meteor_subscription", txId, now, JSON.stringify({ today, plans: claimedPlans })
      );
    }
    storage.sql.exec(
      "UPDATE profiles SET data_json=?,updated_at=? WHERE telegram_id=?",
      JSON.stringify(profile), now, userId
    );

    return {
      ok: true,
      status: 200,
      meteorsAdded,
      balance,
      coinsAdded,
      crystalsAdded,
      claimedPlans,
      profile,
      updatedAt: now,
      subscriptions: readMeteorSubscriptionsSnapshot(storage, userId, now),
    };
  });
}

export function expandClanCapacity(storage, { telegramId, packId, now = Date.now() } = {}) {
  requireStorage(storage);
  const userId = String(telegramId ?? "");
  const pack = findClanCapacityPack(packId);
  if (!TELEGRAM_ID_RE.test(userId) || !Number.isSafeInteger(now) || now <= 0) {
    return { ok: false, status: 400, error: "Некорректный запрос расширения клана" };
  }
  if (!pack) {
    return { ok: false, status: 400, error: "Неизвестный пакет расширения мест в клане" };
  }

  return storage.transactionSync(() => {
    const membership = storage.sql.exec(
      "SELECT clan_id,role FROM clan_members WHERE telegram_id=?",
      userId
    ).toArray()[0];
    if (!membership) {
      return { ok: false, status: 404, error: "Ты не состоишь в клане" };
    }
    if (!["leader", "coleader"].includes(String(membership.role))) {
      return { ok: false, status: 403, error: "Расширять места в клане могут только лидер и со-лидер" };
    }

    const clan = storage.sql.exec(
      "SELECT id,member_limit FROM clans WHERE id=?",
      membership.clan_id
    ).toArray()[0];
    if (!clan) {
      return { ok: false, status: 404, error: "Клан не найден" };
    }

    const currentLimit = Math.max(CLAN_BASE_MEMBER_LIMIT, Math.floor(Number(clan.member_limit) || CLAN_BASE_MEMBER_LIMIT));
    if (currentLimit >= CLAN_MAX_MEMBER_LIMIT) {
      return {
        ok: false,
        status: 409,
        code: "CLAN_MAX_CAPACITY",
        error: "Достигнут максимальный размер клана (" + CLAN_MAX_MEMBER_LIMIT + " мест).",
      };
    }

    const addedSlots = Math.min(pack.slots, CLAN_MAX_MEMBER_LIMIT - currentLimit);
    const nextLimit = currentLimit + addedSlots;

    const balance = readWalletBalance(storage, userId, now);
    if (balance < pack.costMeteors) {
      return {
        ok: false,
        status: 409,
        code: "INSUFFICIENT_METEORS",
        error: "Недостаточно Метеоров. Нужно " + pack.costMeteors + ", доступно " + balance + ".",
      };
    }

    const nextBalance = balance - pack.costMeteors;
    storage.sql.exec(
      "UPDATE meteor_wallets SET balance=?,updated_at=? WHERE telegram_id=?",
      nextBalance, now, userId
    );
    const txId = crypto.randomUUID();
    storage.sql.exec(
      "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
      txId, userId, "clan_capacity_upgrade", -pack.costMeteors, nextBalance, "completed",
      "clan_capacity", txId, now, JSON.stringify({ clanId: clan.id, packId: pack.id, addedSlots, previousLimit: currentLimit, nextLimit })
    );
    storage.sql.exec(
      "UPDATE clans SET member_limit=? WHERE id=?",
      nextLimit, clan.id
    );

    return {
      ok: true,
      status: 200,
      clanId: clan.id,
      packId: pack.id,
      addedSlots,
      memberLimit: nextLimit,
      balance: nextBalance,
    };
  });
}
