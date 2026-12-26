const TELEGRAM_ID_RE = /^[0-9]{1,24}$/;
const REFERRAL_CODE_RE = /^[A-Za-z0-9_-]{6,64}$/;
export const REFERRAL_REGISTRATION_COINS = 3000;

function requireStorage(storage) {
  if (!storage?.sql || typeof storage.sql.exec !== "function") {
    throw new TypeError("SQLite storage is required");
  }
}

export function initializeReferralStorage(storage) {
  requireStorage(storage);
  storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS referral_codes (" +
    "code TEXT PRIMARY KEY, telegram_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS referral_attributions (" +
    "referred_id TEXT PRIMARY KEY, referrer_id TEXT NOT NULL, referral_code TEXT NOT NULL, created_at INTEGER NOT NULL, " +
    "CHECK(referred_id <> referrer_id));" +
    "CREATE INDEX IF NOT EXISTS referral_attributions_referrer_idx ON referral_attributions(referrer_id,created_at DESC);" +
    "CREATE TABLE IF NOT EXISTS referral_rewards (" +
    "id TEXT PRIMARY KEY, referrer_id TEXT NOT NULL, referred_id TEXT NOT NULL, " +
    "reward_type TEXT NOT NULL CHECK(reward_type IN ('registration_coins','purchase_meteors','refund_meteors')), " +
    "source_id TEXT NOT NULL, currency TEXT NOT NULL CHECK(currency IN ('coins','meteors')), " +
    "amount INTEGER NOT NULL, created_at INTEGER NOT NULL, details_json TEXT NOT NULL DEFAULT '{}', " +
    "UNIQUE(reward_type,source_id));" +
    "CREATE INDEX IF NOT EXISTS referral_rewards_referrer_idx ON referral_rewards(referrer_id,created_at DESC);" +
    "CREATE TABLE IF NOT EXISTS referral_meteor_debts (" +
    "telegram_id TEXT PRIMARY KEY, balance INTEGER NOT NULL CHECK(balance >= 0), updated_at INTEGER NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS referral_pending_rewards (" +
    "id TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, reward_id TEXT NOT NULL UNIQUE, currency TEXT NOT NULL, " +
    "amount INTEGER NOT NULL CHECK(amount > 0), created_at INTEGER NOT NULL, claimed_at INTEGER NOT NULL DEFAULT 0, cancelled_at INTEGER NOT NULL DEFAULT 0);" +
    "CREATE INDEX IF NOT EXISTS referral_pending_owner_idx ON referral_pending_rewards(telegram_id,claimed_at,cancelled_at);"
  );
}

function createCodeCandidate() {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function ensureReferralCode(storage, telegramId, now = Date.now()) {
  initializeReferralStorage(storage);
  requireStorage(storage);
  const id = String(telegramId ?? "");
  if (!TELEGRAM_ID_RE.test(id) || !Number.isSafeInteger(now) || now <= 0) {
    throw new TypeError("Invalid referral-code owner");
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = storage.sql.exec(
      "SELECT code FROM referral_codes WHERE telegram_id=?",
      id
    ).toArray()[0];
    if (current?.code) return String(current.code);

    const code = createCodeCandidate();
    storage.sql.exec(
      "INSERT OR IGNORE INTO referral_codes (code,telegram_id,created_at) VALUES (?,?,?)",
      code, id, now
    );
    const assigned = storage.sql.exec(
      "SELECT code FROM referral_codes WHERE telegram_id=?",
      id
    ).toArray()[0];
    if (assigned?.code) return String(assigned.code);
  }
  throw new Error("Unable to allocate a unique referral code");
}

/**
 * Must be called inside the account-creation transaction. Attribution is
 * immutable: referred_id is the primary key and existing rows are never
 * updated, even if a later launch carries another start_param.
 */
export function createReferralAttribution(storage, { referredId, referralCode, now = Date.now() } = {}) {
  initializeReferralStorage(storage);
  requireStorage(storage);
  const referred = String(referredId ?? "");
  const code = String(referralCode ?? "");
  if (!TELEGRAM_ID_RE.test(referred) || !REFERRAL_CODE_RE.test(code) ||
      !Number.isSafeInteger(now) || now <= 0) return null;

  const existing = storage.sql.exec(
    "SELECT referrer_id,referral_code,created_at FROM referral_attributions WHERE referred_id=?",
    referred
  ).toArray()[0];
  if (existing) {
    return { referrerId: String(existing.referrer_id), referralCode: String(existing.referral_code), created: false };
  }

  const inviter = storage.sql.exec(
    "SELECT telegram_id FROM referral_codes WHERE code=?",
    code
  ).toArray()[0];
  const referrer = String(inviter?.telegram_id ?? "");
  if (!TELEGRAM_ID_RE.test(referrer) || referrer === referred) return null;

  storage.sql.exec(
    "INSERT OR IGNORE INTO referral_attributions (referred_id,referrer_id,referral_code,created_at) VALUES (?,?,?,?)",
    referred, referrer, code, now
  );
  const saved = storage.sql.exec(
    "SELECT referrer_id,referral_code,created_at FROM referral_attributions WHERE referred_id=?",
    referred
  ).toArray()[0];
  if (!saved || String(saved.referrer_id) !== referrer) return null;
  return { referrerId: referrer, referralCode: String(saved.referral_code), created: true };
}

/**
 * Must be called in the same transaction that creates the referred account.
 * The reward table and economy ledger jointly make the grant auditable and
 * exactly-once; the profile is updated in that same transaction.
 */
export function grantReferralRegistrationCoins(storage, { referredId, now = Date.now() } = {}) {
  initializeReferralStorage(storage);
  requireStorage(storage);
  const referred = String(referredId ?? "");
  if (!TELEGRAM_ID_RE.test(referred) || !Number.isSafeInteger(now) || now <= 0) return null;

  const attribution = storage.sql.exec(
    "SELECT referrer_id FROM referral_attributions WHERE referred_id=?",
    referred
  ).toArray()[0];
  const referrer = String(attribution?.referrer_id ?? "");
  if (!TELEGRAM_ID_RE.test(referrer) || referrer === referred) return null;

  const prior = storage.sql.exec(
    "SELECT id FROM referral_rewards WHERE reward_type=? AND source_id=?",
    "registration_coins", referred
  ).toArray()[0];
  if (prior) return { duplicate: true, referrerId: referrer, coins: 0 };

  const details = { referredId: referred, referrerId: referrer, pending: true };
  const rewardId = crypto.randomUUID();
  storage.sql.exec(
    "INSERT INTO referral_rewards (id,referrer_id,referred_id,reward_type,source_id,currency,amount,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?)",
    rewardId, referrer, referred, "registration_coins", referred, "coins", REFERRAL_REGISTRATION_COINS, now, JSON.stringify(details)
  );
  storage.sql.exec(
    "INSERT INTO referral_pending_rewards (id,telegram_id,reward_id,currency,amount,created_at) VALUES (?,?,?,?,?,?)",
    crypto.randomUUID(), referrer, rewardId, "coins", REFERRAL_REGISTRATION_COINS, now
  );
  return { duplicate: false, referrerId: referrer, coins: REFERRAL_REGISTRATION_COINS, pending: true };
}

function readPositiveInteger(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function readNonNegativeInteger(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function writeMeteorWallet(storage, telegramId, balance, now) {
  storage.sql.exec(
    "INSERT INTO meteor_wallets (telegram_id,balance,updated_at) VALUES (?,?,?) " +
    "ON CONFLICT(telegram_id) DO UPDATE SET balance=excluded.balance,updated_at=excluded.updated_at",
    telegramId, balance, now
  );
}

function writeReferralDebt(storage, telegramId, balance, now) {
  if (balance > 0) {
    storage.sql.exec(
      "INSERT INTO referral_meteor_debts (telegram_id,balance,updated_at) VALUES (?,?,?) " +
      "ON CONFLICT(telegram_id) DO UPDATE SET balance=excluded.balance,updated_at=excluded.updated_at",
      telegramId, balance, now
    );
  } else {
    storage.sql.exec("DELETE FROM referral_meteor_debts WHERE telegram_id=?", telegramId);
  }
}

/**
 * Collect an outstanding referral chargeback from a new wallet credit.
 * The caller must already have credited the amount and must call this helper
 * inside the same transaction. Purchase and referral bonus credits use
 * separate provider namespaces so their ledger keys cannot collide.
 */
export function collectReferralDebtFromIncomingCredit(storage, {
  telegramId, amount, sourceId, sourceType, now = Date.now(),
} = {}) {
  requireStorage(storage);
  const user = String(telegramId ?? "");
  const source = String(sourceId ?? "");
  const incoming = readPositiveInteger(amount);
  if (!TELEGRAM_ID_RE.test(user) || !/^[0-9a-f-]{36}$/i.test(source) ||
      !incoming || !["purchase", "referral_bonus"].includes(sourceType) ||
      !Number.isSafeInteger(now) || now <= 0) return null;

  const provider = sourceType === "purchase"
    ? "purchase_referral_debt_recovery"
    : "referral_bonus_debt_recovery";
  const prior = storage.sql.exec(
    "SELECT id FROM meteor_transactions WHERE provider=? AND provider_charge_id=?",
    provider, source
  ).toArray()[0];
  if (prior) return { duplicate: true, withheld: 0 };

  const debtRow = storage.sql.exec(
    "SELECT balance FROM referral_meteor_debts WHERE telegram_id=?",
    user
  ).toArray()[0];
  const debt = readNonNegativeInteger(debtRow?.balance);
  if (debt <= 0) return { duplicate: false, withheld: 0, remainingDebt: 0 };

  const wallet = storage.sql.exec(
    "SELECT balance FROM meteor_wallets WHERE telegram_id=?",
    user
  ).toArray()[0];
  const currentBalance = readNonNegativeInteger(wallet?.balance);
  // A caller must first add the complete credit. Fail closed if the wallet
  // does not contain it, rather than silently erasing an outstanding debt.
  if (!wallet || currentBalance < incoming) {
    throw new Error("Referral debt recovery credit is missing from the Meteor wallet");
  }

  const withheld = Math.min(debt, incoming);
  if (withheld <= 0) return { duplicate: false, withheld: 0, remainingDebt: debt };
  const balance = currentBalance - withheld;
  const remainingDebt = debt - withheld;
  const details = {
    sourceType,
    sourceId: source,
    incomingAmount: incoming,
    withheld,
    debtBefore: debt,
    debtAfter: remainingDebt,
  };

  writeMeteorWallet(storage, user, balance, now);
  writeReferralDebt(storage, user, remainingDebt, now);
  storage.sql.exec(
    "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
    crypto.randomUUID(), user, "referral_debt_recovery", -withheld, balance,
    "completed", provider, source, now, JSON.stringify(details)
  );
  return { duplicate: false, withheld, remainingDebt, balance };
}

/**
 * A refunded personal purchase must undo any chargeback debt collection that
 * used that purchase's Meteors. Restore the withheld amount to the outstanding
 * referral debt and make only the non-withheld part of the purchase refundable
 * from the wallet. This is called inside refundMeteorPayment's transaction.
 */
export function restoreReferralDebtRecoveryOnPurchaseRefund(storage, {
  telegramId, orderId, now = Date.now(),
} = {}) {
  requireStorage(storage);
  const user = String(telegramId ?? "");
  const source = String(orderId ?? "");
  if (!TELEGRAM_ID_RE.test(user) || !/^[0-9a-f-]{36}$/i.test(source) ||
      !Number.isSafeInteger(now) || now <= 0) return null;

  const recovery = storage.sql.exec(
    "SELECT amount,details_json FROM meteor_transactions WHERE telegram_id=? AND kind='referral_debt_recovery' AND provider=? AND provider_charge_id=?",
    user, "purchase_referral_debt_recovery", source
  ).toArray()[0];
  if (!recovery) return { duplicate: false, restored: 0 };

  const prior = storage.sql.exec(
    "SELECT id FROM meteor_transactions WHERE telegram_id=? AND provider=? AND provider_charge_id=?",
    user, "purchase_referral_debt_recovery_refund", source
  ).toArray()[0];
  if (prior) return { duplicate: true, restored: 0 };

  let details = {};
  try {
    const parsed = JSON.parse(recovery.details_json || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = parsed;
  } catch {}
  const recordedWithheld = readPositiveInteger(details.withheld);
  const ledgerWithheld = Math.abs(Number(recovery.amount) || 0);
  if (!recordedWithheld || !Number.isSafeInteger(ledgerWithheld) ||
      ledgerWithheld !== recordedWithheld || details.sourceType !== "purchase" ||
      String(details.sourceId || "") !== source) {
    throw new Error("Referral debt recovery ledger is inconsistent; refusing an unsafe refund");
  }

  const debtRow = storage.sql.exec(
    "SELECT balance FROM referral_meteor_debts WHERE telegram_id=?",
    user
  ).toArray()[0];
  const currentDebt = readNonNegativeInteger(debtRow?.balance);
  const restoredDebt = currentDebt + recordedWithheld;
  if (!Number.isSafeInteger(restoredDebt)) {
    throw new RangeError("Referral Meteor debt overflow");
  }
  writeReferralDebt(storage, user, restoredDebt, now);

  const wallet = storage.sql.exec(
    "SELECT balance FROM meteor_wallets WHERE telegram_id=?",
    user
  ).toArray()[0];
  const walletBalance = readNonNegativeInteger(wallet?.balance);
  const reversalDetails = {
    orderId: source,
    sourceType: "purchase",
    restored: recordedWithheld,
    debtBefore: currentDebt,
    debtAfter: restoredDebt,
  };
  storage.sql.exec(
    "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
    crypto.randomUUID(), user, "referral_debt_recovery_reversal", 0, walletBalance,
    "completed", "purchase_referral_debt_recovery_refund", source, now,
    JSON.stringify(reversalDetails)
  );
  return { duplicate: false, restored: recordedWithheld, remainingDebt: restoredDebt };
}

/**
 * Called inside settleMeteorPayment's transaction. A referral award first
 * repays any outstanding refund debt; only the remainder enters the wallet.
 */
export function rewardReferralMeteorPurchase(storage, { referredId, orderId, meteors, now = Date.now() } = {}) {
  requireStorage(storage);
  const referred = String(referredId ?? "");
  const source = String(orderId ?? "");
  const purchasedMeteors = readPositiveInteger(meteors);
  if (!TELEGRAM_ID_RE.test(referred) || !/^[0-9a-f-]{36}$/i.test(source) ||
      !purchasedMeteors || !Number.isSafeInteger(now) || now <= 0) return null;

  const attribution = storage.sql.exec(
    "SELECT referrer_id FROM referral_attributions WHERE referred_id=?",
    referred
  ).toArray()[0];
  const referrer = String(attribution?.referrer_id ?? "");
  if (!TELEGRAM_ID_RE.test(referrer) || referrer === referred) return null;

  const prior = storage.sql.exec(
    "SELECT id FROM referral_rewards WHERE reward_type=? AND source_id=?",
    "purchase_meteors", source
  ).toArray()[0];
  if (prior) return { duplicate: true, referrerId: referrer, bonus: 0, credited: 0 };

  const bonus = Math.floor(purchasedMeteors * 0.10);
  if (bonus <= 0) return null;
  const details = { orderId: source, referredId: referred, bonus, credited: 0, debtRepaid: 0, pending: true };
  const rewardId = crypto.randomUUID();
  storage.sql.exec(
    "INSERT INTO referral_rewards (id,referrer_id,referred_id,reward_type,source_id,currency,amount,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?)",
    rewardId, referrer, referred, "purchase_meteors", source, "meteors", bonus, now, JSON.stringify(details)
  );
  storage.sql.exec(
    "INSERT INTO referral_pending_rewards (id,telegram_id,reward_id,currency,amount,created_at) VALUES (?,?,?,?,?,?)",
    crypto.randomUUID(), referrer, rewardId, "meteors", bonus, now
  );
  return { duplicate: false, referrerId: referrer, bonus, credited: 0, pending: true };
}

/**
 * Called inside refundMeteorPayment's transaction. Refunds claw back only
 * Meteors that were actually credited; any spent amount becomes a debt.
 * Amount previously used to repay an older debt is restored to that debt.
 */
export function refundReferralMeteorPurchase(storage, { orderId, now = Date.now() } = {}) {
  requireStorage(storage);
  const source = String(orderId ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(source) || !Number.isSafeInteger(now) || now <= 0) return null;

  const purchase = storage.sql.exec(
    "SELECT referrer_id,referred_id,amount,details_json FROM referral_rewards WHERE reward_type=? AND source_id=?",
    "purchase_meteors", source
  ).toArray()[0];
  if (!purchase) return null;

  const prior = storage.sql.exec(
    "SELECT id FROM referral_rewards WHERE reward_type=? AND source_id=?",
    "refund_meteors", source
  ).toArray()[0];
  if (prior) return { duplicate: true, referrerId: String(purchase.referrer_id), debited: 0 };

  const pendingRow = storage.sql.exec(
    "SELECT p.id,p.amount FROM referral_pending_rewards p JOIN referral_rewards r ON r.id=p.reward_id WHERE r.reward_type=? AND r.source_id=? AND p.claimed_at=0 AND p.cancelled_at=0",
    "purchase_meteors", source
  ).toArray()[0];
  if (pendingRow) {
    storage.sql.exec("UPDATE referral_pending_rewards SET cancelled_at=? WHERE id=? AND claimed_at=0 AND cancelled_at=0", now, pendingRow.id);
    storage.sql.exec(
      "INSERT INTO referral_rewards (id,referrer_id,referred_id,reward_type,source_id,currency,amount,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?)",
      crypto.randomUUID(), String(purchase.referrer_id), String(purchase.referred_id), "refund_meteors", source, "meteors",
      -readPositiveInteger(pendingRow.amount), now, JSON.stringify({ cancelledPending: true })
    );
    return { duplicate: false, referrerId: String(purchase.referrer_id), debited: 0, cancelledPending: true };
  }

  const referrer = String(purchase.referrer_id ?? "");
  const referred = String(purchase.referred_id ?? "");
  const bonus = readPositiveInteger(purchase.amount);
  if (!TELEGRAM_ID_RE.test(referrer) || !TELEGRAM_ID_RE.test(referred) ||
      referrer === referred || bonus <= 0) return null;

  let details = {};
  try {
    const parsed = JSON.parse(purchase.details_json || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = parsed;
  } catch {}
  const credited = Math.min(bonus, readNonNegativeInteger(details.credited));
  const debtRepaid = Math.min(bonus - credited, readNonNegativeInteger(details.debtRepaid));
  if (credited + debtRepaid !== bonus) {
    throw new Error("Referral reward ledger is inconsistent; refusing an unsafe refund");
  }

  const wallet = storage.sql.exec(
    "SELECT balance FROM meteor_wallets WHERE telegram_id=?",
    referrer
  ).toArray()[0];
  const currentBalance = readNonNegativeInteger(wallet?.balance);
  const debited = Math.min(currentBalance, credited);
  const shortfall = credited - debited;
  const balance = currentBalance - debited;

  const debtRow = storage.sql.exec(
    "SELECT balance FROM referral_meteor_debts WHERE telegram_id=?",
    referrer
  ).toArray()[0];
  const currentDebt = readNonNegativeInteger(debtRow?.balance);
  const debtRestored = debtRepaid + shortfall;
  const nextDebt = currentDebt + debtRestored;
  if (!Number.isSafeInteger(nextDebt)) throw new RangeError("Referral Meteor debt overflow");

  if (debited > 0) writeMeteorWallet(storage, referrer, balance, now);
  if (debtRestored > 0 || currentDebt > 0) writeReferralDebt(storage, referrer, nextDebt, now);

  const refundDetails = {
    orderId: source, referredId: referred, bonus, debited, shortfall,
    debtRepaidRestored: debtRepaid, debtRestored,
  };
  storage.sql.exec(
    "INSERT INTO referral_rewards (id,referrer_id,referred_id,reward_type,source_id,currency,amount,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?)",
    crypto.randomUUID(), referrer, referred, "refund_meteors", source,
    "meteors", -bonus, now, JSON.stringify(refundDetails)
  );
  if (debtRestored > 0) {
    storage.sql.exec(
      "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
      crypto.randomUUID(), referrer, "referral_debt_adjustment", 0, balance, "completed",
      "referral_stars_refund_debt", source, now,
      JSON.stringify({
        orderId: source,
        referredId: referred,
        restoredDebtRepaid: debtRepaid,
        newDebtFromSpentBonus: shortfall,
        debtBefore: currentDebt,
        debtAfter: nextDebt,
      })
    );
  }
  if (debited > 0) {
    storage.sql.exec(
      "INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)",
      crypto.randomUUID(), referrer, "referral_refund", -debited, balance, "completed",
      "referral_stars_refund", source, now, JSON.stringify(refundDetails)
    );
  }
  return { duplicate: false, referrerId: referrer, bonus, debited, shortfall, debtRestored, balance };
}

/** Atomically claim all queued referral rewards. Caller must use transactionSync. */
export function claimReferralRewards(storage, { telegramId, now = Date.now() } = {}) {
  initializeReferralStorage(storage);
  requireStorage(storage);
  const user = String(telegramId ?? "");
  if (!TELEGRAM_ID_RE.test(user) || !Number.isSafeInteger(now) || now <= 0) return null;
  const rows = storage.sql.exec(
    "SELECT p.id,p.reward_id,p.currency,p.amount,r.details_json FROM referral_pending_rewards p " +
    "JOIN referral_rewards r ON r.id=p.reward_id WHERE p.telegram_id=? AND p.claimed_at=0 AND p.cancelled_at=0 ORDER BY p.created_at,p.id",
    user
  ).toArray();
  const coins = rows.filter(r => r.currency === "coins").reduce((sum,r) => sum + readPositiveInteger(r.amount), 0);
  const meteors = rows.filter(r => r.currency === "meteors").reduce((sum,r) => sum + readPositiveInteger(r.amount), 0);
  if (!Number.isSafeInteger(coins) || !Number.isSafeInteger(meteors)) throw new RangeError("Referral reward total overflow");
  if (!rows.length) return { claimed:false, coins:0, meteors:0 };
  if (coins > 0) {
    const profileRow = storage.sql.exec("SELECT data_json FROM profiles WHERE telegram_id=?", user).toArray()[0];
    let profile = {};
    try { const parsed=JSON.parse(profileRow?.data_json || "{}"); if(parsed && typeof parsed==="object" && !Array.isArray(parsed)) profile=parsed; } catch {}
    const nextCoins = readNonNegativeInteger(profile.coins) + coins;
    if (!Number.isSafeInteger(nextCoins)) throw new RangeError("Coin balance overflow");
    profile.coins = nextCoins;
    storage.sql.exec("INSERT INTO profiles (telegram_id,data_json,updated_at) VALUES (?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET data_json=excluded.data_json,updated_at=excluded.updated_at", user, JSON.stringify(profile), now);
    storage.sql.exec("INSERT INTO economy_transactions (id,telegram_id,kind,currency,amount,balance_after,created_at,details_json) VALUES (?,?,?,?,?,?,?,?)", crypto.randomUUID(), user, "referral_claim", "coins", coins, nextCoins, now, JSON.stringify({ rewardCount: rows.length }));
  }
  let meteorDebtRepaid = 0;
  if (meteors > 0) {
    const walletRow = storage.sql.exec("SELECT balance FROM meteor_wallets WHERE telegram_id=?", user).toArray()[0];
    const nextWallet = readNonNegativeInteger(walletRow?.balance) + meteors;
    if (!Number.isSafeInteger(nextWallet)) throw new RangeError("Meteor balance overflow");
    writeMeteorWallet(storage, user, nextWallet, now);
    const claimId = crypto.randomUUID();
    storage.sql.exec("INSERT INTO meteor_transactions (id,telegram_id,kind,amount,balance_after,status,provider,provider_charge_id,created_at,details_json) VALUES (?,?,?,?,?,?,?,?,?,?)", claimId, user, "referral_claim", meteors, nextWallet, "completed", "referral_claim", claimId, now, JSON.stringify({ rewardCount: rows.length }));
    const debtRecovery = collectReferralDebtFromIncomingCredit(storage, { telegramId:user, amount:meteors, sourceId:claimId, sourceType:"referral_bonus", now });
    if (!debtRecovery) throw new Error("Unable to settle referral claim debt");
    meteorDebtRepaid = readNonNegativeInteger(debtRecovery.withheld);
  }
  let debtRemaining = meteorDebtRepaid;
  for (const row of rows) {
    let details = {}; try { details=JSON.parse(row.details_json || "{}"); } catch {}
    details.pending = false;
    details.claimedAt = now;
    if (row.currency === "meteors") {
      const amount = readPositiveInteger(row.amount);
      details.debtRepaid = Math.min(amount, debtRemaining);
      details.credited = amount - details.debtRepaid;
      debtRemaining -= details.debtRepaid;
    }
    storage.sql.exec("UPDATE referral_rewards SET details_json=? WHERE id=?", JSON.stringify(details), row.reward_id);
  }
  storage.sql.exec("UPDATE referral_pending_rewards SET claimed_at=? WHERE telegram_id=? AND claimed_at=0 AND cancelled_at=0", now, user);
  return { claimed:true, coins, meteors };
}
