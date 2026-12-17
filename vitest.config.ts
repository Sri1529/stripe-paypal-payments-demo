import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    env: {
      NODE_ENV: "test",
      // Dummy values only - the test suite never contacts Stripe, PayPal or a database.
      DATABASE_URL: "postgresql://user:password@localhost:5432/payments_test",
      STRIPE_SECRET_KEY: "sk_test_dummy",
      STRIPE_WEBHOOK_SECRET: "whsec_test_dummy_secret",
      PAYPAL_CLIENT_ID: "paypal-client-id-dummy",
      PAYPAL_CLIENT_SECRET: "paypal-client-secret-dummy",
      PAYPAL_WEBHOOK_ID: "paypal-webhook-id-dummy",
    },
  },
});
