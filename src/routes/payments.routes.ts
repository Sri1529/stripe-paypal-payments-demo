import { Router, type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { NotFoundError, ValidationError } from "../lib/errors";
import type { StripeService } from "../services/stripe.service";
import type { PayPalService } from "../services/paypal.service";

const url = z.string().url();
const currency = z.string().length(3).regex(/^[A-Za-z]{3}$/).transform((c) => c.toLowerCase());
const idempotencyKey = z.string().min(8).max(255).optional();

export const stripeCheckoutSchema = z
  .object({
    mode: z.enum(["payment", "subscription"]).default("payment"),
    currency: currency.default("eur"),
    amount: z.number().int().positive().max(99_999_999).optional(),
    priceId: z.string().startsWith("price_").optional(),
    interval: z.enum(["month", "year"]).optional(),
    productName: z.string().min(1).max(120).default("Demo product"),
    quantity: z.number().int().positive().max(100).default(1),
    customerEmail: z.string().email().optional(),
    successUrl: url,
    cancelUrl: url,
    idempotencyKey,
  })
  .refine((v) => v.priceId || v.amount, { message: "Either amount or priceId is required", path: ["amount"] });

/** PayPal expects a decimal string with at most 2 decimal places. */
export const paypalOrderSchema = z.object({
  amount: z
    .union([z.string(), z.number().positive()])
    .transform((v) => (typeof v === "number" ? v.toFixed(2) : v.trim()))
    .refine((v) => /^\d{1,8}(\.\d{1,2})?$/.test(v) && Number(v) > 0, {
      message: "amount must be a positive decimal with at most 2 decimal places",
    })
    .transform((v) => Number(v).toFixed(2)),
  currency: currency.default("eur"),
  description: z.string().max(127).optional(),
  returnUrl: url.optional(),
  cancelUrl: url.optional(),
  idempotencyKey,
});

export function parseOrThrow<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ValidationError("Invalid request body", result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  return result.data;
}

const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res, next).catch(next);

export function paymentsRouter(stripe: StripeService, paypal: PayPalService): Router {
  const router = Router();

  // POST /api/payments/stripe/checkout - create a one-time or subscription Checkout Session
  router.post(
    "/stripe/checkout",
    asyncHandler(async (req, res) => {
      const body = parseOrThrow(stripeCheckoutSchema, req.body);
      const key = body.idempotencyKey ?? (req.header("Idempotency-Key") || randomUUID());
      const { payment, checkoutUrl } = await stripe.createCheckoutSession({ ...body, idempotencyKey: key });
      res.status(201).json({ paymentId: payment.id, sessionId: payment.providerPaymentId, checkoutUrl, status: payment.status, idempotencyKey: key });
    }),
  );

  // POST /api/payments/paypal/orders - create a PayPal order
  router.post(
    "/paypal/orders",
    asyncHandler(async (req, res) => {
      const body = parseOrThrow(paypalOrderSchema, req.body);
      const key = body.idempotencyKey ?? (req.header("Idempotency-Key") || randomUUID());
      const { payment, orderId, approveUrl } = await paypal.createOrder({ ...body, idempotencyKey: key });
      res.status(201).json({ paymentId: payment.id, orderId, approveUrl, status: payment.status, idempotencyKey: key });
    }),
  );

  // POST /api/payments/paypal/orders/:orderId/capture - capture an approved order
  router.post(
    "/paypal/orders/:orderId/capture",
    asyncHandler(async (req, res) => {
      const orderId = z.string().min(1).max(64).parse(req.params.orderId);
      const { payment, captureStatus } = await paypal.captureOrder(orderId);
      res.json({ paymentId: payment.id, orderId, captureStatus, status: payment.status });
    }),
  );

  // GET /api/payments/:id - read local payment state
  router.get(
    "/:id",
    asyncHandler(async (req, res) => {
      const payment = await prisma.payment.findUnique({ where: { id: req.params.id }, include: { subscription: true } });
      if (!payment) throw new NotFoundError("Payment not found");
      res.json(payment);
    }),
  );

  return router;
}
