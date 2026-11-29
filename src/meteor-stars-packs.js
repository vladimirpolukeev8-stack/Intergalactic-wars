/**
 * Meteor pack catalogue shared by the Worker and the AccountStore.
 *
 * `priceRub` is a display reference only. Telegram charges `stars` (XTR) and
 * never RUB. Values must be confirmed by the adult project owner before the
 * `METEOR_PAYMENTS_ENABLED` switch is turned on.
 */
export const METEOR_PACKS = [
  // Cheap live-payment smoke test: one real Star buys five Meteors.
  { id: "meteor_test", meteors: 5, stars: 1, priceRub: null, test: true },
  { id: "meteor_10", meteors: 10, stars: 15, priceRub: 20 },
  { id: "meteor_50", meteors: 50, stars: 75, priceRub: 100 },
  { id: "meteor_100", meteors: 100, stars: 150, priceRub: 200 },
  { id: "meteor_250", meteors: 250, stars: 375, priceRub: 500 },
  { id: "meteor_500", meteors: 500, stars: 750, priceRub: 1000 },
  { id: "meteor_1000", meteors: 1000, stars: 1500, priceRub: 2000 },
];

export function findMeteorPack(packId) {
  const id = String(packId ?? "");
  return METEOR_PACKS.find((pack) => pack.id === id) || null;
}

/**
 * Live payments require all three pieces to be configured:
 * the explicit switch, the bot token (to create invoices) and the webhook
 * secret (to authenticate payment updates). Missing any of them keeps the
 * whole flow disabled instead of creating invoices that can never settle.
 */
export function meteorPaymentsEnabled(env) {
  return env?.METEOR_PAYMENTS_ENABLED === "true" &&
    typeof env?.TELEGRAM_BOT_TOKEN === "string" && env.TELEGRAM_BOT_TOKEN.length > 0 &&
    typeof env?.TELEGRAM_WEBHOOK_SECRET === "string" && env.TELEGRAM_WEBHOOK_SECRET.length > 0;
}
