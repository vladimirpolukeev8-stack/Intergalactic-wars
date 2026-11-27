# Meteor wallet and Telegram Stars readiness audit

Status: **test infrastructure only — production payments are not implemented**.

This document records the repository state inspected after PR #92. It is an engineering checklist, not a declaration that the game is ready to accept money.

## Confirmed in the repository

- The game has six Meteor pack definitions in `src/index.js` (10, 50, 100, 250, 500, and 1,000 Meteors; RUB values are display references).
- The authenticated `GET /api/meteors` route proxies to the AccountStore.
- The AccountStore `GET /meteors` route reads the server-side wallet and returns the pack catalogue with `paymentsEnabled: false`.
- Production wallet tables exist: `meteor_wallets` and `meteor_transactions`.
- The production transaction table has a unique constraint on `(provider, provider_charge_id)`.
- Telegram Stars validation, Bot API contract helpers, test route, test ledger, hardening helpers, and end-to-end lifecycle tests exist as isolated test utilities.
- The test route is not mounted into the public Worker route tree. The test ledger uses separate `meteor_test_*` tables and must remain isolated from the production wallet.
- The latest recorded PR #92 deployment completed successfully. A successful deployment validates the deployed code; it does not mean payment processing is implemented.

## Production gaps identified

The inspected `src/index.js` does not currently contain a production Telegram Stars invoice creation flow or production webhook/update handler for payment settlement. The current public Meteor API is read-only. The isolated test helpers do not constitute a production payment integration.

Before any production payment release, an adult project owner and qualified reviewer must verify the complete implementation against the current official Telegram Bot API documentation and applicable platform requirements. At minimum, the review must cover:

1. Authenticity and authorization of incoming Telegram updates.
2. Server-side order creation and immutable association between order, Telegram user, pack, currency, and amount.
3. Exact validation of `XTR` currency, expected amount, payload, and payer identity before accepting checkout.
4. Credit only after a verified `successful_payment` update; never on invoice creation or pre-checkout approval.
5. Atomic settlement across order state, wallet balance, and transaction history.
6. Idempotency for duplicate deliveries and charge identifiers, including cross-account replay attempts.
7. Refund handling and a durable audit trail, using Telegram's current documented refund flow.
8. Operational controls: secret management, update delivery/retry behavior, monitoring, reconciliation, support, and incident response.
9. Automated tests against the production handler using mocked Telegram transport, plus deployment verification.
10. A release review confirming that the production wallet cannot be modified by client input or test-only endpoints.

## Safety invariants to preserve during development

- Keep `paymentsEnabled: false` until the production implementation has been independently reviewed and approved by the adult project owner.
- Do not expose test routes or test-ledger operations through public Worker routing.
- Never credit Meteors from client-side state or from `pre_checkout_query`.
- Never reuse the test ledger as the production wallet.
- Do not store bot tokens or other secrets in source control, client code, logs, or issue comments.
- Keep Crystals and Meteors as separate currencies and ledgers.

## Scope of this audit

This is a source-level review of the repository files and recorded CI/deployment results available during the audit. It is not a live payment test, a production database migration test, a security certification, or confirmation of real-money readiness.
