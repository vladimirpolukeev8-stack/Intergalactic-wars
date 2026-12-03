/**
 * Pure pity rules for server-authoritative character crate rolls.
 * Secret rarity 6 bypasses pity guarantees but still resets both counters,
 * matching the established crate behavior.
 */
export function applyCharacterCratePity(rolledRarity, sinceEpic, sinceLeg) {
  if (!Number.isInteger(rolledRarity) || rolledRarity < 1 || rolledRarity > 6 ||
      !Number.isSafeInteger(sinceEpic) || sinceEpic < 0 ||
      !Number.isSafeInteger(sinceLeg) || sinceLeg < 0) {
    throw new TypeError("Invalid character crate pity input");
  }

  let rarity = rolledRarity;
  if (rarity !== 6) {
    if (sinceLeg >= 50) rarity = Math.max(rarity, 4);
    else if (sinceEpic >= 15 && rarity < 3) rarity = 3;
  }

  return {
    rarity,
    sinceEpic: rarity >= 3 ? 0 : sinceEpic,
    sinceLeg: rarity >= 4 ? 0 : sinceLeg,
  };
}
