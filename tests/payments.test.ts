import { beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";

/**
 * In-memory stand-in for the Prisma client. It emulates the unique constraint on
 * webhook_events (provider, eventId) by throwing a P2002 error, so the real
 * idempotency logic runs unchanged and completely offline.
 */
vi.mock("../src/lib/prisma", () => {
  type Row = Record<string, any>;
  let seq = 0;
  const payments: Row[] = [];
  const subscriptions: Row[] = [];
  const webhookEvents: Row[] = [];

  const p2002 = () => Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === "OR") return (v as Row[]).some((w) => matches(row, w));
      if (v && typeof v === "object" && !(v instanceof Date)) {
        if ("not" in v) return row[k] !== v.not;
        // composite unique selectors, e.g. { provider_eventId: { provider, eventId } }
        return matches(row, v);
      }
      return row[k] === v;
    });

  const webhookEvent = {
    create: async ({ data }: { data: Row }) => {
      if (webhookEvents.some((e) => e.provider === data.provider && e.eventId === data.eventId)) throw p2002();
      const row = { id: `wh_${++seq}`, processedAt: null, error: null, createdAt: new Date(), ...data };
      webhookEvents.push(row);
      return row;
    },
    findUnique: async ({ where }: { where: Row }) => webhookEvents.find((e) => matches(e, where)) ?? null,
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = webhookEvents.find((e) => matches(e, where));
      if (!row) throw new Error("Record not found");
      Object.assign(row, data);
      return row;
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = webhookEvents.filter((e) => matches(e, where));
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    },
  };

  const payment = {
    create: async ({ data }: { data: Row }) => {
      if (data.idempotencyKey && payments.some((p) => p.idempotencyKey === data.idempotencyKey)) throw p2002();
      const row = { id: `pay_${++seq}`, status: "PENDING", providerPaymentId: null, subscriptionId: null, ...data };
      payments.push(row);
      return row;
    },
    findUnique: async ({ where }: { where: Row }) => payments.find((p) => matches(p, where)) ?? null,
    findFirst: async ({ where }: { where: Row }) => payments.find((p) => matches(p, where)) ?? null,
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = payments.find((p) => matches(p, where));
      if (!row) throw new Error("Record not found");
      Object.assign(row, data);
      return row;
    },
    upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const row = payments.find((p) => matches(p, where));
      if (row) return Object.assign(row, update);
      const created = { id: `pay_${++seq}`, status: "PENDING", ...create };
      payments.push(created);
      return created;
    },
  };

  const subscription = {
    upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const row = subscriptions.find((s) => matches(s, where));
      if (row) return Object.assign(row, update);
      const created = { id: `sub_${++seq}`, ...create };
      subscriptions.push(created);
      return created;
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = subscriptions.filter((s) => matches(s, where));
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    },
  };

  return {
    prisma: { payment, subscription, webhookEvent },
    __db: { payments, subscriptions, webhookEvents },
  };
});

import * as prismaModule from "../src/lib/prisma";
import { createApp } from "../src/app";
import { StripeService } from "../src/services/stripe.service";
import { PayPalService, decimalToMinorUnits, paypalBaseUrl } from "../src/services/paypal.service";
import { processIdempotently } from "../src/services/webhook-idempotency";
import { canTransition, nextStatus } from "../src/domain/payment-state";
import { paypalOrderSchema, stripeCheckoutSchema } from "../src/routes/payments.routes";

const db = (prismaModule as unknown as { __db: { payments: any[]; subscriptions: any[]; webhookEvents: any[] } }).__db;

const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET!;
const stripeSdk = new Stripe("sk_test_dummy");

function makeStripeService() {
  return new StripeService(stripeSdk, WEBHOOK_SECRET);
}

function makePayPalService(fetchFn: typeof fetch = vi.fn() as unknown as typeof fetch) {
  return new PayPalService(
    { environment: "sandbox", clientId: "id", clientSecret: "secret", webhookId: "wh" },
    fetchFn,
  );
}

beforeEach(() => {
  db.payments.length = 0;
  db.subscriptions.length = 0;
  db.webhookEvents.length = 0;
});

describe("Idempotent webhook processing", () => {
  it("processes an event once and skips redeliveries", async () => {
    const handler = vi.fn(async () => {});
    const event = { provider: "STRIPE" as const, eventId: "evt_1", eventType: "checkout.session.completed", payload: {} };

    expect(await processIdempotently(event, handler)).toBe("processed");
    expect(await processIdempotently(event, handler)).toBe("duplicate");
    expect(await processIdempotently(event, handler)).toBe("duplicate");

    expect(handler).toHaveBeenCalledTimes(1);
    expect(db.webhookEvents).toHaveLength(1);
    expect(db.webhookEvents[0].processedAt).toBeInstanceOf(Date);
  });

  it("treats the same event id from different providers as distinct", async () => {
    const handler = vi.fn(async () => {});
    await processIdempotently({ provider: "STRIPE", eventId: "same", eventType: "x", payload: {} }, handler);
    await processIdempotently({ provider: "PAYPAL", eventId: "same", eventType: "x", payload: {} }, handler);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("records the failure and retries the event on the provider's next delivery", async () => {
    const event = { provider: "PAYPAL" as const, eventId: "WH-9", eventType: "PAYMENT.CAPTURE.COMPLETED", payload: {} };
    const failing = vi.fn(async () => {
      throw new Error("temporary db error");
    });

    await expect(processIdempotently(event, failing)).rejects.toThrow("temporary db error");
    expect(db.webhookEvents[0].error).toBe("temporary db error");
    expect(db.webhookEvents[0].processedAt).toBeNull();

    const retry = vi.fn(async () => {});
    expect(await processIdempotently(event, retry)).toBe("processed");
    expect(retry).toHaveBeenCalledTimes(1);
    expect(await processIdempotently(event, retry)).toBe("duplicate");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("deduplicates Stripe checkout.session.completed delivered twice end-to-end", async () => {
    db.payments.push({ id: "pay_a", provider: "STRIPE", providerPaymentId: "cs_test_1", status: "PENDING" });
    const service = makeStripeService();
    const event = {
      id: "evt_checkout_1",
      type: "checkout.session.completed",
      data: { object: { id: "cs_test_1", mode: "payment", payment_status: "paid" } },
    } as unknown as Stripe.Event;

    expect(await service.handleEvent(event)).toBe("processed");
    expect(await service.handleEvent(event)).toBe("duplicate");
    expect(db.payments[0].status).toBe("SUCCEEDED");
  });
});

describe("Stripe webhook signature verification", () => {
  const payload = JSON.stringify({ id: "evt_sig", type: "checkout.session.completed", data: { object: {} } });

  it("accepts a correctly signed payload", () => {
    const header = stripeSdk.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
    const event = makeStripeService().constructEvent(Buffer.from(payload), header);
    expect(event.id).toBe("evt_sig");
  });

  it("rejects a payload signed with the wrong secret", () => {
    const header = stripeSdk.webhooks.generateTestHeaderString({ payload, secret: "whsec_wrong" });
    expect(() => makeStripeService().constructEvent(Buffer.from(payload), header)).toThrow(/signature verification failed/i);
  });

  it("rejects a tampered payload", () => {
    const header = stripeSdk.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
    const tampered = payload.replace("evt_sig", "evt_hacked");
    expect(() => makeStripeService().constructEvent(Buffer.from(tampered), header)).toThrow(/signature/i);
  });

  it("rejects a missing signature header", () => {
    expect(() => makeStripeService().constructEvent(Buffer.from(payload), undefined)).toThrow(/Missing Stripe-Signature/);
  });

  it("returns HTTP 400 for an invalid signature via the webhook route", async () => {
    const app = createApp({ stripe: makeStripeService(), paypal: makePayPalService() });
    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/webhooks/stripe`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": "t=1,v1=deadbeef" },
        body: payload,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_SIGNATURE");

      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe("PayPal order payload validation", () => {
  it("accepts a valid order and normalises the amount", () => {
    const parsed = paypalOrderSchema.parse({ amount: "19.9", currency: "EUR" });
    expect(parsed.amount).toBe("19.90");
    expect(parsed.currency).toBe("eur");
  });

  it("accepts numeric amounts", () => {
    expect(paypalOrderSchema.parse({ amount: 5 }).amount).toBe("5.00");
  });

  const invalidOrders: Array<[Record<string, unknown>, string]> = [
    [{ amount: "-1.00" }, "negative"],
    [{ amount: "0" }, "zero"],
    [{ amount: "10.999" }, "too many decimals"],
    [{ amount: "abc" }, "non numeric"],
    [{ amount: "10.00", currency: "EURO" }, "invalid currency"],
    [{ amount: "10.00", returnUrl: "not-a-url" }, "invalid return url"],
  ];
  it("rejects invalid PayPal orders", () => {
    for (const [input] of invalidOrders) {
      expect(paypalOrderSchema.safeParse(input).success).toBe(false);
    }
  });

  it("requires amount or priceId for Stripe checkout", () => {
    const base = { successUrl: "https://example.com/ok", cancelUrl: "https://example.com/cancel" };
    expect(stripeCheckoutSchema.safeParse(base).success).toBe(false);
    expect(stripeCheckoutSchema.safeParse({ ...base, amount: 2500 }).success).toBe(true);
    expect(stripeCheckoutSchema.safeParse({ ...base, mode: "subscription", priceId: "price_123" }).success).toBe(true);
  });

  it("selects the sandbox or live API host", () => {
    expect(paypalBaseUrl("sandbox")).toBe("https://api-m.sandbox.paypal.com");
    expect(paypalBaseUrl("live")).toBe("https://api-m.paypal.com");
  });

  it("converts decimal amounts to minor units", () => {
    expect(decimalToMinorUnits("19.99")).toBe(1999);
    expect(decimalToMinorUnits("5")).toBe(500);
    expect(decimalToMinorUnits("0.10")).toBe(10);
  });

  it("caches the OAuth2 access token between calls", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: "tok_123", expires_in: 3600 }), { status: 200 }),
    ) as unknown as typeof fetch;
    const service = makePayPalService(fetchFn);
    expect(await service.getAccessToken()).toBe("tok_123");
    expect(await service.getAccessToken()).toBe("tok_123");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("Payment state transitions", () => {
  it("allows the normal lifecycle", () => {
    expect(canTransition("PENDING", "SUCCEEDED")).toBe(true);
    expect(canTransition("PENDING", "FAILED")).toBe(true);
    expect(canTransition("PENDING", "CANCELED")).toBe(true);
    expect(canTransition("FAILED", "SUCCEEDED")).toBe(true);
    expect(canTransition("SUCCEEDED", "REFUNDED")).toBe(true);
  });

  it("never moves a terminal or completed payment backwards", () => {
    expect(canTransition("SUCCEEDED", "PENDING")).toBe(false);
    expect(canTransition("SUCCEEDED", "FAILED")).toBe(false);
    expect(canTransition("REFUNDED", "SUCCEEDED")).toBe(false);
    expect(canTransition("CANCELED", "SUCCEEDED")).toBe(false);
    expect(nextStatus("SUCCEEDED", "FAILED")).toBe("SUCCEEDED");
    expect(nextStatus("PENDING", "PENDING")).toBe("PENDING");
  });

  it("marks a payment FAILED on PAYMENT.CAPTURE.DENIED but ignores a later stale denial after success", async () => {
    db.payments.push({ id: "pay_p", provider: "PAYPAL", providerPaymentId: "ORDER1", status: "PENDING" });
    const service = makePayPalService();
    const denied = {
      id: "WH-DENIED",
      event_type: "PAYMENT.CAPTURE.DENIED",
      resource: { id: "CAP1", supplementary_data: { related_ids: { order_id: "ORDER1" } } },
    };
    vi.spyOn(service, "verifyWebhookSignature").mockResolvedValue(true);

    await service.handleWebhook({}, Buffer.from(JSON.stringify(denied)));
    expect(db.payments[0].status).toBe("FAILED");

    const completed = { ...denied, id: "WH-DONE", event_type: "PAYMENT.CAPTURE.COMPLETED" };
    await service.handleWebhook({}, Buffer.from(JSON.stringify(completed)));
    expect(db.payments[0].status).toBe("SUCCEEDED");

    const staleDenial = { ...denied, id: "WH-DENIED-2" };
    await service.handleWebhook({}, Buffer.from(JSON.stringify(staleDenial)));
    expect(db.payments[0].status).toBe("SUCCEEDED");
  });

  it("rejects unverified PayPal webhooks", async () => {
    const service = makePayPalService();
    vi.spyOn(service, "verifyWebhookSignature").mockResolvedValue(false);
    const body = Buffer.from(JSON.stringify({ id: "WH-X", event_type: "PAYMENT.CAPTURE.COMPLETED", resource: { id: "C" } }));
    await expect(service.handleWebhook({}, body)).rejects.toThrow(/verification failed/);
    expect(db.webhookEvents).toHaveLength(0);
  });
});

describe("Stripe subscription events", () => {
  it("marks a subscription PAST_DUE on invoice.payment_failed and CANCELED on deletion", async () => {
    const service = makeStripeService();
    await service.handleEvent({
      id: "evt_inv_fail",
      type: "invoice.payment_failed",
      data: { object: { id: "in_1", subscription: "sub_123", amount_due: 999, currency: "eur" } },
    } as unknown as Stripe.Event);
    expect(db.subscriptions[0].status).toBe("PAST_DUE");
    expect(db.payments[0].status).toBe("FAILED");

    await service.handleEvent({
      id: "evt_inv_ok",
      type: "invoice.payment_succeeded",
      data: { object: { id: "in_2", subscription: "sub_123", currency: "eur" } },
    } as unknown as Stripe.Event);
    expect(db.subscriptions[0].status).toBe("ACTIVE");

    await service.handleEvent({
      id: "evt_sub_del",
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_123" } },
    } as unknown as Stripe.Event);
    expect(db.subscriptions[0].status).toBe("CANCELED");
  });
});
