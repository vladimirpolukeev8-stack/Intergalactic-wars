/**
 * Telegram webhook authentication plus isolated test-only Stars helpers.
 *
 * verifyTelegramWebhookSecret is used by the production Worker to validate
 * Telegram's configured secret_token header. It is a shared-secret check, not
 * a Telegram request signature. The remaining order/ledger helpers below are
 * pure test fixtures and are not mounted into production wallet operations.
 */

// Stage 1: Telegram webhook authentication uses Telegram's configured
// secret_token header. It is a shared-secret check, not a Telegram signature.
export function verifyTelegramWebhookSecret(request, expectedSecret) {
  if (!request || typeof request.headers?.get !== "function" ||
      typeof expectedSecret !== "string" ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(expectedSecret)) return false;
  const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(supplied)) return false;
  let mismatch = supplied.length ^ expectedSecret.length;
  const length = Math.max(supplied.length, expectedSecret.length);
  for (let i = 0; i < length; i += 1) {
    mismatch |= (supplied.charCodeAt(i) || 0) ^ (expectedSecret.charCodeAt(i) || 0);
  }
  return mismatch === 0;
}

// Stage 2/3: explicit order lifecycle. This pure transition function has no
// persistence or wallet side effects. Refunds are modeled only for test cases.
export function transitionMeteorTestOrder(order, action, now = Date.now()) {
  if (!order || typeof order !== "object" ||
      !["pending", "settled", "cancelled", "refunded"].includes(order.status) ||
      !Number.isSafeInteger(now) || now <= 0) {
    return { ok: false, reason: "invalid_order_or_timestamp" };
  }
  if (action === "cancel") {
    if (order.status === "cancelled") return { ok: true, duplicate: true, order: { ...order } };
    if (order.status !== "pending") return { ok: false, reason: "order_not_cancellable" };
    return { ok: true, duplicate: false, order: { ...order, status: "cancelled", cancelledAt: now } };
  }
  if (action === "refund") {
    if (order.status === "refunded") return { ok: true, duplicate: true, order: { ...order } };
    if (order.status !== "settled") return { ok: false, reason: "order_not_refundable" };
    return { ok: true, duplicate: false, order: { ...order, status: "refunded", refundedAt: now } };
  }
  return { ok: false, reason: "unsupported_order_action" };
}

// Stage 4: deterministic ledger reconciliation. Transactions must be supplied
// oldest-first and represent positive credits in this test-only ledger.
export function reconcileMeteorTestLedger(walletBalance, transactions) {
  if (!Number.isSafeInteger(walletBalance) || walletBalance < 0 || !Array.isArray(transactions)) {
    return { ok: false, reason: "invalid_reconciliation_input" };
  }
  let runningBalance = 0;
  for (let index = 0; index < transactions.length; index += 1) {
    const row = transactions[index];
    if (!row || !Number.isSafeInteger(Number(row.meteors)) || Number(row.meteors) <= 0 ||
        !Number.isSafeInteger(Number(row.balance_after))) {
      return { ok: false, reason: "invalid_transaction", index };
    }
    runningBalance += Number(row.meteors);
    if (!Number.isSafeInteger(runningBalance) || runningBalance !== Number(row.balance_after)) {
      return { ok: false, reason: "transaction_balance_mismatch", index, expected: runningBalance };
    }
  }
  if (runningBalance !== walletBalance) {
    return { ok: false, reason: "wallet_balance_mismatch", expected: runningBalance, actual: walletBalance };
  }
  return { ok: true, balance: runningBalance, transactionCount: transactions.length };
}

export function classifyMeteorTestFailure({ status, networkError } = {}) {
  if (networkError === true) return { retryable: true, class: "network", retryAfter: "backoff" };
  if (!Number.isInteger(status)) return { retryable: false, class: "unknown", retryAfter: "never" };
  if (status === 408 || status === 429 || status >= 500) {
    return { retryable: true, class: status === 429 ? "rate_limit" : "transient", retryAfter: "backoff" };
  }
  return { retryable: false, class: "permanent", retryAfter: "never" };
}
