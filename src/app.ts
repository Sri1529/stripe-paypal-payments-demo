import express, { type NextFunction, type Request, type Response } from "express";
import Stripe from "stripe";
import { getEnv } from "./config/env";
import { AppError } from "./lib/errors";
import { StripeService } from "./services/stripe.service";
import { PayPalService } from "./services/paypal.service";
import { paymentsRouter } from "./routes/payments.routes";
import { webhooksRouter } from "./routes/webhooks.routes";

export interface AppDependencies {
  stripe: StripeService;
  paypal: PayPalService;
}

export function buildDefaultDependencies(): AppDependencies {
  const env = getEnv();
  return {
    stripe: new StripeService(new Stripe(env.STRIPE_SECRET_KEY), env.STRIPE_WEBHOOK_SECRET),
    paypal: new PayPalService({
      environment: env.PAYPAL_ENV,
      clientId: env.PAYPAL_CLIENT_ID,
      clientSecret: env.PAYPAL_CLIENT_SECRET,
      webhookId: env.PAYPAL_WEBHOOK_ID,
    }),
  };
}

export function createApp(deps: AppDependencies = buildDefaultDependencies()) {
  const app = express();
  app.disable("x-powered-by");

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", uptime: process.uptime(), timestamp: new Date().toISOString() });
  });

  // Raw body is required for webhook signature verification - mount BEFORE express.json().
  app.use("/webhooks", express.raw({ type: "application/json", limit: "1mb" }), webhooksRouter(deps.stripe, deps.paypal));

  app.use(express.json({ limit: "100kb" }));
  app.use("/api/payments", paymentsRouter(deps.stripe, deps.paypal));

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } });
  });

  // Central error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json({ error: { code: "INVALID_JSON", message: "Malformed JSON body" } });
      return;
    }
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
  });

  return app;
}
