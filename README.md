# Stripe & PayPal Payments Demo

A production-style payment service built with **Node.js, TypeScript, Express, Prisma and PostgreSQL**. It integrates **Stripe Checkout** (one-time payments and subscriptions) and the **PayPal Orders v2 API**, and processes webhooks from both providers **idempotently** using a database-backed event log.

> Built by [Sri Hari Duraisamy](https://github.com/Sri1529) as a portfolio showcase of payment-integration patterns used in real agency and SaaS platforms.

## Features

- **Stripe Checkout** for one-time payments and subscriptions, with Stripe idempotency keys and a locally unique `idempotencyKey` so retried requests never create duplicate sessions.
- **Stripe webhook verification** with `stripe.webhooks.constructEvent` on the raw request body.
- **Stripe events handled:** `checkout.session.completed`, `invoice.payment_succeeded`, `invoice.payment_failed`, `customer.subscription.deleted`.
- **PayPal**: OAuth2 client-credentials token (cached, sandbox/live configurable), create order, capture order, and webhook verification through PayPal's `/v1/notifications/verify-webhook-signature` endpoint.
- **PayPal events handled:** `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.DENIED`.
- **Idempotent webhooks**: every event is stored in the `WebhookEvent` table with a unique `(provider, eventId)` constraint. Redelivered events are acknowledged but not applied twice; events whose processing failed are retried on the provider's next delivery.
- **Safe payment state machine**: out-of-order events can never move a `SUCCEEDED` payment back to `FAILED` or revive a terminal state.
- **Input validation** with Zod, centralised error handling, `/health` endpoint.
- **Offline test suite** (Vitest) with a mocked database: no real API keys or network needed.
- Docker, Docker Compose (PostgreSQL 16) and GitHub Actions CI.

## Architecture

```
src/
├── index.ts                     # HTTP server bootstrap + graceful shutdown
├── app.ts                       # Express app: raw-body webhooks, JSON routes, error handler
├── config/env.ts                # Zod-validated environment configuration
├── domain/payment-state.ts      # Payment status transition rules
├── lib/
│   ├── prisma.ts                # Prisma client singleton
│   └── errors.ts                # Typed application errors
├── routes/
│   ├── payments.routes.ts       # REST endpoints + Zod schemas
│   └── webhooks.routes.ts       # Stripe & PayPal webhook endpoints
└── services/
    ├── stripe.service.ts        # Checkout Sessions, signature verification, event handling
    ├── paypal.service.ts        # OAuth2, Orders v2, webhook verification, event handling
    └── webhook-idempotency.ts   # Database-backed "process exactly once" helper
prisma/schema.prisma             # Payment, Subscription, WebhookEvent models
tests/payments.test.ts           # Unit + HTTP tests
```

## Webhook & idempotency flow

```mermaid
sequenceDiagram
    autonumber
    participant P as Stripe / PayPal
    participant API as Express webhook route
    participant S as Provider service
    participant DB as PostgreSQL

    P->>API: POST /webhooks/stripe (raw body + signature)
    API->>S: constructEvent(rawBody, signature)
    alt invalid signature
        S-->>API: WebhookSignatureError
        API-->>P: 400 Invalid signature
    else valid signature
        S->>DB: INSERT webhook_events (provider, eventId)
        alt unique constraint violation (event already seen)
            DB-->>S: P2002
            S->>DB: SELECT existing event
            alt processed or in progress
                S-->>API: duplicate
                API-->>P: 200 OK (no side effects)
            else previous attempt failed
                S->>DB: reclaim event (atomic update)
            end
        end
        S->>DB: apply business logic (update Payment / Subscription)
        alt handler succeeded
            S->>DB: SET processedAt = now()
            API-->>P: 200 OK (processed)
        else handler failed
            S->>DB: SET error = message
            API-->>P: 5xx (provider retries later)
        end
    end
```

## API endpoints

| Method | Path | Description |
| ------ | ---- | ----------- |
| GET | `/health` | Liveness check |
| POST | `/api/payments/stripe/checkout` | Create a Stripe Checkout Session (`mode`: `payment` or `subscription`) |
| POST | `/api/payments/paypal/orders` | Create a PayPal order (Orders v2) |
| POST | `/api/payments/paypal/orders/:orderId/capture` | Capture an approved PayPal order |
| GET | `/api/payments/:id` | Get a payment and its subscription |
| POST | `/webhooks/stripe` | Stripe webhook receiver (signature verified) |
| POST | `/webhooks/paypal` | PayPal webhook receiver (signature verified) |

Clients may pass an idempotency key in the body (`idempotencyKey`) or in the `Idempotency-Key` header; otherwise one is generated.

### Example requests

```bash
# One-time Stripe payment (amount in cents)
curl -X POST http://localhost:3000/api/payments/stripe/checkout \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1001-attempt-1" \
  -d '{
    "mode": "payment",
    "amount": 2500,
    "currency": "eur",
    "productName": "Pro plan setup",
    "successUrl": "http://localhost:3000/success",
    "cancelUrl": "http://localhost:3000/cancel"
  }'

# Stripe subscription
curl -X POST http://localhost:3000/api/payments/stripe/checkout \
  -H "Content-Type: application/json" \
  -d '{
    "mode": "subscription",
    "priceId": "price_123",
    "successUrl": "http://localhost:3000/success",
    "cancelUrl": "http://localhost:3000/cancel"
  }'

# PayPal order
curl -X POST http://localhost:3000/api/payments/paypal/orders \
  -H "Content-Type: application/json" \
  -d '{ "amount": "19.99", "currency": "EUR", "description": "Demo order" }'

# Capture after buyer approval
curl -X POST http://localhost:3000/api/payments/paypal/orders/<ORDER_ID>/capture
```

### Local webhook testing

```bash
# Stripe CLI forwards events and prints a whsec_... secret for STRIPE_WEBHOOK_SECRET
stripe listen --forward-to localhost:3000/webhooks/stripe
```

For PayPal, register `https://<your-tunnel>/webhooks/paypal` as a webhook in the PayPal Developer Dashboard and put its id in `PAYPAL_WEBHOOK_ID`.

## Getting started

### With Docker Compose

```bash
git clone https://github.com/Sri1529/stripe-paypal-payments-demo.git
cd stripe-paypal-payments-demo
cp .env.example .env        # fill in your Stripe/PayPal TEST credentials
docker compose up --build
curl http://localhost:3000/health
```

The app container syncs the Prisma schema to PostgreSQL on start-up and listens on port 3000.

### Without Docker

Requires Node.js 20+ and a local PostgreSQL instance.

```bash
npm ci
cp .env.example .env        # set DATABASE_URL and provider test keys
npx prisma generate
npx prisma db push
npm run dev
```

### Scripts

| Script | Description |
| ------ | ----------- |
| `npm run dev` | Start in watch mode with tsx |
| `npm run build` | Generate Prisma Client and compile TypeScript to `dist/` |
| `npm start` | Run the compiled server |
| `npm run typecheck` | Type-check source and tests |
| `npm test` | Run the Vitest suite (offline, mocked database) |
| `npm run prisma:push` | Sync the Prisma schema to the database |

## Environment variables

| Variable | Required | Default | Description |
| -------- | -------- | ------- | ----------- |
| `NODE_ENV` | no | `development` | `development`, `test` or `production` |
| `PORT` | no | `3000` | HTTP port |
| `APP_URL` | no | `http://localhost:3000` | Public base URL of the app |
| `DATABASE_URL` | yes | – | PostgreSQL connection string |
| `STRIPE_SECRET_KEY` | yes | – | Stripe secret key (use `sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | yes | – | Stripe webhook signing secret (`whsec_...`) |
| `PAYPAL_ENV` | no | `sandbox` | `sandbox` or `live` |
| `PAYPAL_CLIENT_ID` | yes | – | PayPal REST app client id |
| `PAYPAL_CLIENT_SECRET` | yes | – | PayPal REST app client secret |
| `PAYPAL_WEBHOOK_ID` | yes | – | PayPal webhook id used for signature verification |

Never commit a real `.env` file; `.env.example` contains placeholders only.

## Testing

```bash
npm test
```

The suite covers idempotent webhook deduplication (including retry after a failed attempt), Stripe signature verification (valid, wrong secret, tampered payload, missing header, HTTP 400), PayPal order payload validation, OAuth token caching, payment state transitions and Stripe subscription events.

## Production notes

- This demo syncs the schema with `prisma db push`. For real deployments, use versioned migrations (`prisma migrate`).
- Always use HTTPS endpoints for webhooks and keep provider secrets in a secrets manager.

## License

[MIT](LICENSE) © 2026 Sri Hari Duraisamy
