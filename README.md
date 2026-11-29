# Intergalactic Wars — Online Server

Отдельный Cloudflare Worker для онлайн-подбора и WebSocket-релея игровых событий. Telegram game Worker остаётся отдельным сервисом.

## Эндпоинты

- `GET /health` — проверка доступности и возможностей очередей.
- `GET /ws?playerId=<unique-id>&rating=<number>&roster=<json>` — WebSocket-подключение.
- Параметр `mode` выбирает очередь: `ranked_duel` или `boss_coop`.

## Очереди подбора

| Режим | Игроков в матче | Персонажей в составе игрока |
| --- | ---: | ---: |
| `ranked_duel` (режим по умолчанию для старого клиента) | 2 | 3 |
| `boss_coop` | 3 | 1 |

Старый клиент, который не передаёт `mode`, продолжает попадать в `ranked_duel`. Очереди разных режимов изолированы друг от друга.

Для кооперативного босса клиент передаёт `mode=boss_coop` и массив из одного ID персонажа. После набора трёх игроков сервер отправляет каждому пакет `matched` с полем `team`, содержащим всех трёх участников.

## Протокол WebSocket

Сервер отправляет `waiting`, затем `matched` участникам собранной группы. Внутри матча сервер пересылает ограниченный набор событий `input`, `action`, `snapshot`, `hit`, `leave` и `ping) другим участникам комнаты. В пересылаемом событии указываются `playerId` и `teamIndex`.

При отключении участника остальные получают `opponent-disconnected`.

## Локальный запуск

```bash
npm install
npm run dev
```

## Развёртывание

```bash
npx wrangler login
npm run deploy
```

После первого deploy Cloudflare создаёт Durable Object namespace согласно миграции в `wrangler.toml`.

## Донаты (Telegram Stars)

Магазин Метеоров работает на серверном кошельке. Оплата в Telegram Stars
включена в `main` (`METEOR_PAYMENTS_ENABLED = "true"`) после настройки секретов
и webhook. Включать и держать оплату может только совершеннолетний владелец бота.

- `src/meteor-stars-packs.js` — наборы, цены в звёздах, флаг включения.
- `src/meteor-stars-orders.js` — заказы, атомарное начисление, возвраты.
- `src/telegram-bot-api.js` — `createInvoiceLink`, `answerPreCheckoutQuery`.
- `POST /api/meteors/orders` — создать счёт (нужна авторизация).
- `POST /api/telegram/webhook` — `pre_checkout_query`, `successful_payment`, `refunded_payment`.

Полная инструкция, включая ответ на вопрос «куда приходят звёзды»:
[`docs/telegram-stars-production.md`](docs/telegram-stars-production.md).

## Ограничения текущего этапа

Это серверный транспорт и подбор групп, а не авторитетный игровой сервер. Он не рассчитывает физику, попадания, здоровье или победителя и не должен использоваться как источник подтверждённого рейтингового результата.

Поддержка очереди `boss_coop` добавлена на сервере как основа следующего клиентского этапа. Игровой клиент пока не подключён к этой очереди и не реализует совместный бой с тремя игроками. Текущий клиент продолжает использовать старую очередь `ranked_duel`.

## Telegram game Worker

Telegram launch URL остаётся прежним Worker `orange-meadow-ad87`. Статическая сборка находится в `public/index.html` и публикуется отдельно от сервера подбора.

Команда публикации Telegram game Worker:

```bash
npx wrangler deploy --config wrangler-game.toml
```

Команда публикации онлайн-сервера остаётся:

```bash
npx wrangler deploy
```
