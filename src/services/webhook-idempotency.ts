import type { PaymentProvider } from "@prisma/client";
import { prisma } from "../lib/prisma";

export type ProcessOutcome = "processed" | "duplicate";

export function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "P2002";
}

export interface IncomingWebhookEvent {
  provider: PaymentProvider;
  eventId: string;
  eventType: string;
  payload: unknown;
}

/**
 * Runs `handler` at most once per (provider, eventId), backed by the
 * `webhook_events` table and its unique (provider, eventId) constraint.
 *
 * 1. Insert the event row. The unique constraint guarantees only one delivery wins.
 * 2. If the row already exists:
 *    - already processed            -> duplicate, skip (acknowledge with 2xx)
 *    - still being processed        -> duplicate, skip
 *    - previously failed (error set) -> atomically reclaim it and retry
 * 3. Run the handler; mark the row processed on success. On error store the
 *    message and rethrow, so the provider receives a 5xx and retries later.
 */
export async function processIdempotently(
  event: IncomingWebhookEvent,
  handler: () => Promise<void>,
): Promise<ProcessOutcome> {
  try {
    await prisma.webhookEvent.create({
      data: {
        provider: event.provider,
        eventId: event.eventId,
        eventType: event.eventType,
        payload: event.payload as object,
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;

    const existing = await prisma.webhookEvent.findUnique({
      where: { provider_eventId: { provider: event.provider, eventId: event.eventId } },
    });
    if (!existing || existing.processedAt || !existing.error) return "duplicate";

    // Reclaim a failed event; the `error: { not: null }` guard makes this atomic.
    const claimed = await prisma.webhookEvent.updateMany({
      where: { id: existing.id, processedAt: null, error: { not: null } },
      data: { error: null },
    });
    if (claimed.count === 0) return "duplicate";
  }

  try {
    await handler();
    await prisma.webhookEvent.update({
      where: { provider_eventId: { provider: event.provider, eventId: event.eventId } },
      data: { processedAt: new Date(), error: null },
    });
    return "processed";
  } catch (err) {
    await prisma.webhookEvent.update({
      where: { provider_eventId: { provider: event.provider, eventId: event.eventId } },
      data: { error: err instanceof Error ? err.message : String(err) },
    });
    throw err;
  }
}
