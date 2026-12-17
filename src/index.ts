import { createApp } from "./app";
import { getEnv } from "./config/env";
import { prisma } from "./lib/prisma";

const env = getEnv();
const server = createApp().listen(env.PORT, () => {
  console.log(`Payments API listening on port ${env.PORT} (${env.NODE_ENV})`);
});

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
