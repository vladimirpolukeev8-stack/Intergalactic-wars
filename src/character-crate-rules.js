/**
 * Server-side character crate pity rules.
 *
 * The profile counters must already be normalized and incremented for the
 * current summon before this function is called.
 */
export function applyCharacterCratePity(profile, rolledRarity) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw new TypeError("A character profile is required");
  }

  if (!Number.isInteger(rolledRarity) || rolledRarity < 1 || rolledRarity > 6) {
    throw new RangeError("Character rarity must be an integer from 1 to 6");
  }

  let rarity = rolledRarity;

  // Secret drops are independent of normal pity. A legendary guarantee is a
  // floor, not an exact rarity: it must never downgrade a mythic result.
  if (rarity !== 6) {
    if (profile.sinceLeg >= 50) {
      rarity = Math.max(rarity, 4);
    } else if (profile.sinceEpic >= 15 && rarity < 3) {
      rarity = 3;
    }
  }

  if (rarity >= 3) profile.sinceEpic = 0;
  if (rarity >= 4) profile.sinceLeg = 0;

  return rarity;
}
