import Stripe from "stripe";
import type { Payment, SubscriptionStatus } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { NotFoundError, WebhookSignatureError } from "../lib/errors";
import { canTransition } from "../domain/payment-state";
import { processIdempotently, type ProcessOutcome } from "./webhook-idempotency";

export interface CreateCheckoutInput {
  mode: "payment" | "subscription";
  currency: string;
  /** Minor units (cents). Required for one-time payments. */
  amount?: number;
  /** Stripe Price id. Optional for subscriptions; inline pricing is used otherwise. */
  priceId?: string;
  interval?: "month" | "year";
  productName: string;
  quantity: number;
  customerEmail?: string;
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
}

export class StripeService {
  constructor(
    private readonly stripe: Stripe,
    private readonly webhookSecret: string,
  ) {}

  /**
   * Creates a Stripe Checkout Session for a one-time payment or a subscription.
   * The idempotency key is forwarded to Stripe AND stored locally (unique), so a
   * retried client request returns the original session instead of creating a new one.
   */
  async createCheckoutSession(input: CreateCheckoutInput): Promise<{ payment: Payment; checkoutUrl: string | null }> {
    const existing = await prisma.payment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing?.providerPaymentId) {
      const session = await this.stripe.checkout.sessions.retrieve(existing.providerPaymentId);
      return { payment: existing, checkoutUrl: session.url };
    }

    const lineItem: Stripe.Checkout.SessionCreateParams.LineItem = input.priceId
      ? { price: input.priceId, quantity: input.quantity }
      : {
          quantity: input.quantity,
          price_data: {
            currency: input.currency,
            unit_amount: input.amount,
            product_data: { name: input.productName },
            ...(input.mode === "subscription" ? { recurring: { interval: input.interval ?? "month" } } : {}),
          },
        };

    const payment =
      existing ??
      (await prisma.payment.create({
        data: {
          provider: "STRIPE",
          status: "PENDING",
          amount: (input.amount ?? 0) * input.quantity,
          currency: input.currency.toUpperCase(),
          description: input.productName,
          customerEmail: input.customerEmail,
          idempotencyKey: input.idempotencyKey,
          metadata: { mode: input.mode },
        },
      }));

    const session = await this.stripe.checkout.sessions.create(
      {
        mode: input.mode,
        line_items: [lineItem],
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        customer_email: input.customerEmail,
        client_reference_id: payment.id,
        metadata: { paymentId: payment.id },
        ...(input.mode === "subscription" ? { subscription_data: { metadata: { paymentId: payment.id } } } : {}),
      },
      { idempotencyKey: input.idempotencyKey },
    );

    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: { providerPaymentId: session.id },
    });
    return { payment: updated, checkoutUrl: session.url };
  }

  /** Verifies the `Stripe-Signature` header against the raw request body. */
  constructEvent(rawBody: Buffer, signature: string | undefined): Stripe.Event {
    if (!signature) throw new WebhookSignatureError("Missing Stripe-Signature header");
    try {
      return this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch (err) {
      throw new WebhookSignatureError(
        `Stripe signature verification failed: ${err instanceof Error ? err.message : "unknown error"}`,
      );
    }
  }

  /** Handles a verified Stripe event exactly once. */
  async handleEvent(event: Stripe.Event): Promise<ProcessOutcome> {
    return processIdempotently(
      { provider: "STRIPE", eventId: event.id, eventType: event.type, payload: event },
      () => this.dispatch(event),
    );
  }

  private async dispatch(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case "checkout.session.completed":
        return this.onCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
      case "invoice.payment_succeeded":
        return this.onInvoicePaid(event.data.object as Stripe.Invoice);
      case "invoice.payment_failed":
        return this.onInvoiceFailed(event.data.object as Stripe.Invoice);
      case "customer.subscription.deleted":
        return this.onSubscriptionDeleted(event.data.object as Stripe.Subscription);
      default:
        // Unhandled event types are acknowledged so Stripe does not retry them.
        return;
    }
  }

  private async onCheckoutCompleted(session: Stripe.Checkout.Session): Promise<void> {
    const payment = await prisma.payment.findFirst({
      where: { provider: "STRIPE", providerPaymentId: session.id },
    });
    if (!payment) throw new NotFoundError(`No payment found for Checkout Session ${session.id}`);

    if (session.mode === "subscription" && typeof session.subscription === "string") {
      const sub = await prisma.subscription.upsert({
        where: { provider_providerSubscriptionId: { provider: "STRIPE", providerSubscriptionId: session.subscription } },
        create: {
          provider: "STRIPE",
          providerSubscriptionId: session.subscription,
          providerCustomerId: typeof session.customer === "string" ? session.customer : null,
          status: "ACTIVE",
          customerEmail: session.customer_details?.email ?? session.customer_email,
        },
        update: { status: "ACTIVE" },
      });
      await prisma.payment.update({ where: { id: payment.id }, data: { subscriptionId: sub.id } });
    }

    // Subscription checkouts and async payment methods may still be unpaid here.
    if (session.payment_status === "paid" || session.mode === "subscription") {
      await this.transitionPayment(payment.id, payment.status, "SUCCEEDED");
    }
  }

  private async onInvoicePaid(invoice: Stripe.Invoice): Promise<void> {
    const subId = subscriptionIdFromInvoice(invoice);
    if (!subId) return;
    await this.upsertSubscription(subId, "ACTIVE", invoice);
  }

  private async onInvoiceFailed(invoice: Stripe.Invoice): Promise<void> {
    const subId = subscriptionIdFromInvoice(invoice);
    if (!subId) return;
    const sub = await this.upsertSubscription(subId, "PAST_DUE", invoice);
    // Record the failed renewal attempt for auditing.
    const invoiceId = invoice.id;
    if (invoiceId) {
      await prisma.payment.upsert({
        where: { provider_providerPaymentId: { provider: "STRIPE", providerPaymentId: invoiceId } },
        create: {
          provider: "STRIPE",
          providerPaymentId: invoiceId,
          status: "FAILED",
          amount: invoice.amount_due ?? 0,
          currency: (invoice.currency ?? "usd").toUpperCase(),
          customerEmail: invoice.customer_email,
          subscriptionId: sub.id,
          description: "Subscription renewal failed",
        },
        update: {},
      });
    }
  }

  private async onSubscriptionDeleted(subscription: Stripe.Subscription): Promise<void> {
    await prisma.subscription.updateMany({
      where: { provider: "STRIPE", providerSubscriptionId: subscription.id },
      data: { status: "CANCELED" },
    });
  }

  private async upsertSubscription(subId: string, status: SubscriptionStatus, invoice: Stripe.Invoice) {
    return prisma.subscription.upsert({
      where: { provider_providerSubscriptionId: { provider: "STRIPE", providerSubscriptionId: subId } },
      create: {
        provider: "STRIPE",
        providerSubscriptionId: subId,
        providerCustomerId: typeof invoice.customer === "string" ? invoice.customer : null,
        status,
        customerEmail: invoice.customer_email,
      },
      update: { status },
    });
  }

  private async transitionPayment(id: string, from: Payment["status"], to: Payment["status"]): Promise<void> {
    if (!canTransition(from, to)) return;
    await prisma.payment.update({ where: { id }, data: { status: to } });
  }
}

/** Works across Stripe API versions (subscription moved under `parent` in newer versions). */
export function subscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  const legacy = (invoice as unknown as { subscription?: string | { id: string } | null }).subscription;
  const parent = (
    invoice as unknown as {
      parent?: { subscription_details?: { subscription?: string | { id: string } | null } | null } | null;
    }
  ).parent?.subscription_details?.subscription;
  const value = legacy ?? parent ?? null;
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}
