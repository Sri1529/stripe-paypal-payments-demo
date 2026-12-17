import { Router, type NextFunction, type Request, type Response } from "express";
import { ValidationError } from "../lib/errors";
import type { StripeService } from "../services/stripe.service";
import type { PayPalService, PayPalWebhookHeaders } from "../services/paypal.service";

const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res, next).catch(next);

/**
 * Webhook routes. They MUST be mounted with express.raw() so the exact bytes
 * signed by the provider are available for signature verification.
 */
export function webhooksRouter(stripe: StripeService, paypal: PayPalService): Router {
  const router = Router();

  router.post(
    "/stripe",
    asyncHandler(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw new ValidationError("Expected raw request body");
      const event = stripe.constructEvent(req.body, req.header("stripe-signature"));
      const outcome = await stripe.handleEvent(event);
      res.status(200).json({ received: true, outcome });
    }),
  );

  router.post(
    "/paypal",
    asyncHandler(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw new ValidationError("Expected raw request body");
      const h = req.headers;
      const headers: PayPalWebhookHeaders = {
        "paypal-auth-algo": h["paypal-auth-algo"] as string | undefined,
        "paypal-cert-url": h["paypal-cert-url"] as string | undefined,
        "paypal-transmission-id": h["paypal-transmission-id"] as string | undefined,
        "paypal-transmission-sig": h["paypal-transmission-sig"] as string | undefined,
        "paypal-transmission-time": h["paypal-transmission-time"] as string | undefined,
      };
      const outcome = await paypal.handleWebhook(headers, req.body);
      res.status(200).json({ received: true, outcome });
    }),
  );

  return router;
}
