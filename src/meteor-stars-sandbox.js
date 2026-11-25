/**
 * In-memory Telegram Stars sandbox harness.
 *
 * TEST ONLY: no Telegram API calls, invoices, secrets, production storage,
 * or production wallet mutations are possible through this module.
 */
import {
  validateMeteorStarsPreCheckout,
  normalizeMeteorStarsSuccessfulPayment,
  isMeteorStarsChargeRecorded,
} from "./meteor-stars-validation.js";

export class MeteorStarsSandbox {
  constructor() {
    this.orders = new Map();
    this.wallets = new Map();
    this.chargeIds = new Set();
    this.nextOrder = 1;
  }

  createOrder({ telegramId, starsAmount, meteors }) {
    if (!/^[0-9]{1,24}$/.test(String(telegramId)) ||
        !Number.isSafeInteger(starsAmount) || starsAmount <= 0 ||
        !Number.isSafeInteger(meteors) || meteors <= 0) {
      throw new TypeError("Invalid sandbox order fixture");
    }
    const id = String(this.nextOrder++);
    const order = {
      id,
      telegramId: String(telegramId),
      starsAmount,
      meteors,
      payload: "TEST_ONLY:meteor-order:" + id,
      status: "pending",
    };
    this.orders.set(id, order);
    return { ...order };
  }

  validatePreCheckout(query, orderId) {
    const order = this.orders.get(String(orderId));
    if (!order || order.status !== "pending") {
      return { ok: false, reason: "order_unavailable" };
    }
    return validateMeteorStarsPreCheckout(query, order);
  }

  settleSuccessfulPayment(message, orderId) {
    const order = this.orders.get(String(orderId));
    if (!order) return { ok: false, reason: "order_not_found" };
    const normalized = normalizeMeteorStarsSuccessfulPayment(message, order);
    if (!normalized.ok) return normalized;

    const chargeId = normalized.payment.telegramPaymentChargeId;
    if (isMeteorStarsChargeRecorded(chargeId, [...this.chargeIds])) {
      return { ok: true, duplicate: true, credited: 0 };
    }
    if (order.status !== "pending") {
      return { ok: false, reason: "order_already_settled" };
    }

    const userId = order.telegramId;
    const balance = (this.wallets.get(userId) || 0) + order.meteors;
    this.wallets.set(userId, balance);
    this.chargeIds.add(chargeId);
    order.status = "settled";
    return { ok: true, duplicate: false, credited: order.meteors, balance };
  }

  getBalance(telegramId) {
    return this.wallets.get(String(telegramId)) || 0;
  }
}
