import type { Payment } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { AppError, NotFoundError, WebhookSignatureError } from "../lib/errors";
import { canTransition } from "../domain/payment-state";
import { processIdempotently, type ProcessOutcome } from "./webhook-idempotency";

export type PayPalEnvironment = "sandbox" | "live";

export interface PayPalConfig {
  environment: PayPalEnvironment;
  clientId: string;
  clientSecret: string;
  webhookId: string;
}

export interface CreatePayPalOrderInput {
  /** Decimal amount as a string with 2 decimals, e.g. "19.99" */
  amount: string;
  currency: string;
  description?: string;
  returnUrl?: string;
  cancelUrl?: string;
  idempotencyKey: string;
}

export interface PayPalWebhookHeaders {
  "paypal-auth-algo"?: string;
  "paypal-cert-url"?: string;
  "paypal-transmission-id"?: string;
  "paypal-transmission-sig"?: string;
  "paypal-transmission-time"?: string;
}

export interface PayPalWebhookEvent {
  id: string;
  event_type: string;
  resource: {
    id: string;
    status?: string;
    custom_id?: string;
    supplementary_data?: { related_ids?: { order_id?: string } };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

const BASE_URLS: Record<PayPalEnvironment, string> = {
  sandbox: "https://api-m.sandbox.paypal.com",
  live: "https://api-m.paypal.com",
};

export function paypalBaseUrl(env: PayPalEnvironment): string {
  return BASE_URLS[env];
}

/** Converts "19.99" to 1999 minor units without floating point drift. */
export function decimalToMinorUnits(amount: string): number {
  const [whole = "0", fraction = ""] = amount.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0").slice(0, 2));
}

export class PayPalService {
  private token: { value: string; expiresAt: number } | null = null;
  private readonly baseUrl: string;

  constructor(
    private readonly config: PayPalConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.baseUrl = paypalBaseUrl(config.environment);
  }

  /** OAuth2 client-credentials grant; the token is cached until shortly before expiry. */
  async getAccessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;

    const credentials = Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString("base64");
    const res = await this.fetchFn(`${this.baseUrl}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
    if (!res.ok) throw new AppError(`PayPal authentication failed (${res.status})`, 502, "PAYPAL_AUTH_ERROR");

    const data = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in - 60) * 1000 };
    return data.access_token;
  }

  private async request<T>(path: string, init: { method: string; body?: unknown; requestId?: string }): Promise<T> {
    const token = await this.getAccessToken();
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.requestId ? { "PayPal-Request-Id": init.requestId } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) {
      throw new AppError(`PayPal request failed (${res.status})`, 502, "PAYPAL_API_ERROR", json);
    }
    return json as T;
  }

  /** Creates a PayPal order (Orders v2) and stores a local PENDING payment. */
  async createOrder(input: CreatePayPalOrderInput): Promise<{ payment: Payment; orderId: string; approveUrl: string | null }> {
    const existing = await prisma.payment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing?.providerPaymentId) {
      return { payment: existing, orderId: existing.providerPaymentId, approveUrl: null };
    }

    const currency = input.currency.toUpperCase();
    const payment =
      existing ??
      (await prisma.payment.create({
        data: {
          provider: "PAYPAL",
          status: "PENDING",
          amount: decimalToMinorUnits(input.amount),
          currency,
          description: input.description,
          idempotencyKey: input.idempotencyKey,
        },
      }));

    const order = await this.request<{ id: string; links?: { rel: string; href: string }[] }>("/v2/checkout/orders", {
      method: "POST",
      requestId: input.idempotencyKey,
      body: {
        intent: "CAPTURE",
        purchase_units: [
          {
            custom_id: payment.id,
            description: input.description,
            amount: { currency_code: currency, value: input.amount },
          },
        ],
        ...(input.returnUrl || input.cancelUrl
          ? { payment_source: { paypal: { experience_context: { return_url: input.returnUrl, cancel_url: input.cancelUrl } } } }
          : {}),
      },
    });

    const updated = await prisma.payment.update({ where: { id: payment.id }, data: { providerPaymentId: order.id } });
    const approveUrl = order.links?.find((l) => l.rel === "approve" || l.rel === "payer-action")?.href ?? null;
    return { payment: updated, orderId: order.id, approveUrl };
  }

  /** Captures an approved order. The webhook remains the source of truth for the final state. */
  async captureOrder(orderId: string): Promise<{ payment: Payment; captureStatus: string }> {
    const payment = await prisma.payment.findFirst({ where: { provider: "PAYPAL", providerPaymentId: orderId } });
    if (!payment) throw new NotFoundError(`No payment found for PayPal order ${orderId}`);

    const result = await this.request<{ status: string }>(`/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
      method: "POST",
      requestId: `capture-${orderId}`,
      body: {},
    });

    let updated = payment;
    if (result.status === "COMPLETED" && canTransition(payment.status, "SUCCEEDED")) {
      updated = await prisma.payment.update({ where: { id: payment.id }, data: { status: "SUCCEEDED" } });
    }
    return { payment: updated, captureStatus: result.status };
  }

  /** Verifies a webhook via PayPal's /v1/notifications/verify-webhook-signature endpoint. */
  async verifyWebhookSignature(headers: PayPalWebhookHeaders, event: unknown): Promise<boolean> {
    const required = [
      "paypal-auth-algo",
      "paypal-cert-url",
      "paypal-transmission-id",
      "paypal-transmission-sig",
      "paypal-transmission-time",
    ] as const;
    if (required.some((h) => !headers[h])) return false;

    const result = await this.request<{ verification_status: string }>(
      "/v1/notifications/verify-webhook-signature",
      {
        method: "POST",
        body: {
          auth_algo: headers["paypal-auth-algo"],
          cert_url: headers["paypal-cert-url"],
          transmission_id: headers["paypal-transmission-id"],
          transmission_sig: headers["paypal-transmission-sig"],
          transmission_time: headers["paypal-transmission-time"],
          webhook_id: this.config.webhookId,
          webhook_event: event,
        },
      },
    );
    return result.verification_status === "SUCCESS";
  }

  async handleWebhook(headers: PayPalWebhookHeaders, rawBody: Buffer): Promise<ProcessOutcome> {
    let event: PayPalWebhookEvent;
    try {
      event = JSON.parse(rawBody.toString("utf8")) as PayPalWebhookEvent;
    } catch {
      throw new AppError("Invalid JSON payload", 400, "INVALID_PAYLOAD");
    }
    if (!event?.id || !event?.event_type) throw new AppError("Malformed PayPal event", 400, "INVALID_PAYLOAD");

    const verified = await this.verifyWebhookSignature(headers, event);
    if (!verified) throw new WebhookSignatureError("PayPal webhook signature verification failed");

    return processIdempotently(
      { provider: "PAYPAL", eventId: event.id, eventType: event.event_type, payload: event },
      () => this.dispatch(event),
    );
  }

  private async dispatch(event: PayPalWebhookEvent): Promise<void> {
    switch (event.event_type) {
      case "PAYMENT.CAPTURE.COMPLETED":
        return this.updateByCapture(event, "SUCCEEDED");
      case "PAYMENT.CAPTURE.DENIED":
        return this.updateByCapture(event, "FAILED");
      default:
        return;
    }
  }

  private async updateByCapture(event: PayPalWebhookEvent, to: Payment["status"]): Promise<void> {
    const orderId = event.resource.supplementary_data?.related_ids?.order_id;
    if (!event.resource.custom_id && !orderId) {
      throw new NotFoundError(`PayPal capture ${event.resource.id} has no reference to a local payment`);
    }
    const payment = await prisma.payment.findFirst({
      where: {
        provider: "PAYPAL",
        OR: [
          ...(event.resource.custom_id ? [{ id: event.resource.custom_id }] : []),
          ...(orderId ? [{ providerPaymentId: orderId }] : []),
        ],
      },
    });
    if (!payment) throw new NotFoundError(`No payment found for PayPal capture ${event.resource.id}`);
    if (canTransition(payment.status, to)) {
      await prisma.payment.update({ where: { id: payment.id }, data: { status: to } });
    }
  }
}
