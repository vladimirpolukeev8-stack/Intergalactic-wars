# Telegram Stars: приём донатов в Intergalactic Wars

Статус на 27.11.2026: **оплата включена** (`METEOR_PAYMENTS_ENABLED = "true"`),
Worker задеплоен, webhook `@Intergalacticwarsbot` указывает на
`/api/telegram/webhook`, `GET /health` отдаёт
`meteorPayments.enabled: true`. Включать и держать оплату может только
совершеннолетний владелец бота. Чтобы выключить — поставь `"false"` и запушь в
`main`: магазин снова покажет «СКОРО», а `/api/meteors/orders` начнёт отвечать
`503 payments_disabled`.

## Куда приходят звёзды

Оплата в Telegram Stars **не приходит на карту, кошелёк или счёт Cloudflare**.
Она зачисляется на **Stars-баланс владельца бота**, то есть того аккаунта
Telegram, который создал бота и чей токен лежит в секрете `TELEGRAM_BOT_TOKEN`.

- Игрок платит звёзды → они попадают в Stars-баланс бота в Telegram.
- Вывод в TON (и дальше) делается через **Fragment** по правилам Telegram:
  действует период удержания и минимальный порог вывода. Актуальные условия
  смотри в кабинете бота / Fragment, а не в этом репозитории.
- В коде нет и не должно быть адреса кошелька: маршрут денег определяется
  только тем, чей это бот.

Поэтому второму разработчику младше 18 лет нельзя быть платёжным владельцем:
Telegram-платежи и вывод требуют совершеннолетнего владельца и соблюдения
правил платформы. Код может писать кто угодно, а `TELEGRAM_BOT_TOKEN`,
`TELEGRAM_WEBHOOK_SECRET` и решение о включении оплаты — только взрослый
владелец проекта.

## Как это работает

1. `POST /api/meteors/orders` (авторизованный игрок, `{ "packId": "meteor_50" }`).
2. AccountStore создаёт заказ в `meteor_orders` (статус `pending`) и возвращает
   уникальный `payload` вида `meteor:v1:<uuid>`.
3. Worker вызывает Bot API `createInvoiceLink` с `currency: "XTR"` и точной
   ценой набора. Ссылка возвращается клиенту.
4. Клиент открывает её через `Telegram.WebApp.openInvoice`.
5. Telegram присылает `pre_checkout_query` на `POST /api/telegram/webhook`.
   Worker сверяет пользователя, валюту, сумму и payload с заказом и отвечает
   `answerPreCheckoutQuery`.
6. После оплаты приходит `message.successful_payment`. Только тогда
   AccountStore атомарно начисляет Метеоры в `meteor_wallets`, пишет строку в
   `meteor_transactions` и переводит заказ в `settled`.
7. Повторная доставка того же `telegram_payment_charge_id` возвращает
   `duplicate: true` и ничего не начисляет.
8. `message.refunded_payment` списывает Метеоры обратно (в пределах остатка),
   фиксируя нехватку в `details_json` заказа.

## Настройка

Секреты Worker (`wrangler secret put ...`):

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN      # уже используется для входа
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET # случайная строка A-Z a-z 0-9 _ -
```

Флаг включается обычной переменной окружения (без секрета):

```bash
npx wrangler deploy --var METEOR_PAYMENTS_ENABLED:true
```

или в `wrangler.toml`:

```toml
[vars]
METEOR_PAYMENTS_ENABLED = "true"
```

Включатель сработает только если одновременно заданы флаг, токен бота и
webhook-секрет. `GET /health` показывает `meteorPayments.enabled` без раскрытия
значений.

Webhook (один раз, URL — публичный адрес online Worker):

```bash
curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -H "content-type: application/json" \
  -d '{"url":"https://<worker-host>/api/telegram/webhook","secret_token":"<WEBHOOK_SECRET>","allowed_updates":["pre_checkout_query","message"]}'
```

Если у бота уже был webhook на другой сервис, Telegram разрешает только один:
сначала проверь `getWebhookInfo`.

### Автоматическая настройка в CI (используется в этом репозитории)

Workflow `deploy-online-worker.yml` на каждый деплой в `main`:

1. проверяет синтаксис всех модулей `src/*.js` и запускает `npm test`;
2. при наличии GitHub Secret `TELEGRAM_BOT_TOKEN` проверяет bot identity через `getMe` (без печати токена);
3. деплоит Worker, затем обновляет настроенные Cloudflare Worker secrets;
4. читает `getWebhookInfo`; если webhook пустой или уже указывает на
   `https://intergalactic-wars-online.vladimirpolukeev8.workers.dev/api/telegram/webhook`,
   вызывает `setWebhook` и проверяет поле `ok` в ответе Telegram;
5. если у бота уже настроен другой webhook, workflow завершается ошибкой и не перезаписывает адрес.

CI больше не создаёт пробные invoice links: такой вызов создавал бы реальные ссылки Telegram Stars при каждом деплое и не заменял бы проверку полного платёжного цикла. Реальную оплату и возврат следует проверять отдельно по согласованию с владельцем бота.

Боевые адреса:

- Worker: `https://intergalactic-wars-online.vladimirpolukeev8.workers.dev`
- Webhook: `https://intergalactic-wars-online.vladimirpolukeev8.workers.dev/api/telegram/webhook`
- Бот: `@Intergalacticwarsbot` (id `9029931150`) — звёзды идут владельцу этого бота.

Включение/выключение оплаты — одна строка в `wrangler.toml`:

```toml
[vars]
METEOR_PAYMENTS_ENABLED = "true"   # "false" или удалить блок = выключено
```

После пуша в `main` workflow сам передеплоит Worker. Проверка:

```bash
curl -s https://intergalactic-wars-online.vladimirpolukeev8.workers.dev/health
# meteorPayments: { enabled: true, botTokenConfigured: true, webhookSecretConfigured: true }
```

## Проверка перед включением

- [ ] Владелец бота совершеннолетний и принимает правила Telegram для платежей.
- [ ] Цены в `src/meteor-stars-packs.js` (`stars`) подтверждены владельцем.
- [ ] `npm test` зелёный (включая `tests/meteor-stars-orders.test.js`).
- [ ] `GET /health` → `meteorPayments: { enabled: false, ... }` до включения.
- [ ] Webhook отвечает `401` без заголовка `X-Telegram-Bot-Api-Secret-Token`.
- [ ] Тестовая покупка самого дешёвого набора, проверка баланса и истории.
- [ ] Проверка повторной доставки update (идемпотентность).
- [ ] Проверка возврата через `refundStarPayment`.
- [ ] `paymentsEnabled: false` остаётся, пока всё выше не подтверждено.

## Проверено на живом Worker (27.11.2026)

- `GET /health` → `meteorPayments: { enabled: true, botTokenConfigured: true, webhookSecretConfigured: true }`.
- `POST /api/telegram/webhook` без `X-Telegram-Bot-Api-Secret-Token` → `401`.
- С верным секретом и посторонним update → `200 {"ok":true,"ignored":true}`.
- Поддельный `successful_payment` с несуществующим payload → `200 credited:0, order_not_found`; кошелёк не тронут.
- `GET /api/meteors` и `POST /api/meteors/orders` без сессии → `401`.
- `npm test` — 74 теста зелёные (включая 9 на заказы/начисления/возвраты/replay).
- AccountStore поднялся с новыми таблицами: `accountStore.reachable: true` в `/health`.

Вручную остаётся проверить только реальную оплату и возврат живыми звёздами:
купить самый дешёвый набор (15 ⭐), убедиться, что баланс вырос на 10 Метеоров и
в истории появилась операция, затем при необходимости оформить возврат через
`refundStarPayment`.

## Что осталось за рамками кода

- Автоматический вывод Stars в TON — это кабинет Telegram/Fragment, не код игры.
- Налоги, оферта, возрастные ограничения и поддержка — на владельце проекта.
- Ручной инструмент возвратов: сейчас возврат обрабатывается по update от
  Telegram; инициация возврата из админки не реализована.


## Привилегия тестового/reference-аккаунта

Однократная выдача повышенного уровня больше не определяется по Telegram `username`, поскольку username можно менять и повторно занимать. Для её включения владелец проекта должен вручную задать Cloudflare Worker secret `REFERENCE_ACCOUNT_TELEGRAM_ID` с неизменяемым Telegram user ID. Если secret отсутствует или имеет неверный формат, специальная выдача отключена. Не добавляй ID в исходный код, публичные переменные или клиентское приложение. Уже выданные флаги в профилях не удаляются.
