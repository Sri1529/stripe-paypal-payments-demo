import type { PaymentStatus } from "@prisma/client";

/**
 * Allowed payment status transitions. Webhooks can arrive out of order or be
 * redelivered, so a terminal state must never be overwritten by an older event.
 */
const TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  PENDING: ["SUCCEEDED", "FAILED", "CANCELED"],
  FAILED: ["PENDING", "SUCCEEDED"], // customer may retry after a failure
  SUCCEEDED: ["REFUNDED"],
  CANCELED: [],
  REFUNDED: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  if (from === to) return false; // no-op, already in that state
  return TRANSITIONS[from].includes(to);
}

/** Returns the next status, or the current one if the transition is not allowed. */
export function nextStatus(from: PaymentStatus, to: PaymentStatus): PaymentStatus {
  return canTransition(from, to) ? to : from;
}
