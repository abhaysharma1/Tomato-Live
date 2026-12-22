import type { OrderActor, OrderStatus } from "../orders/types.js";

export const delayReasons = [
  "PAYMENT_PENDING",
  "RESTAURANT_DELAY",
  "NO_RIDER_AVAILABLE",
  "RIDER_NOT_RESPONDING",
  "RIDER_OFFLINE",
  "DELIVERY_DELAY",
  "ON_SCHEDULE",
  "UNKNOWN",
] as const;

export type DelayReason = (typeof delayReasons)[number];

export interface AskSupportInput {
  order_id: string;
  question: string;
}

export interface SupportOrderDetails {
  order_id: string;
  status: OrderStatus;
  payment_status: string;
  dispatch_status: string;
  rider_assigned: boolean;
  created_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
}

export interface SupportTrackingDetails {
  status: OrderStatus;
  stale: boolean;
  rider_location_available: boolean;
  eta_seconds: number | null;
}

export interface SupportDispatchDetails {
  dispatch_status: string;
  rider_assigned_at: string | null;
  attempts: Array<{ reason_code: string; count: number }>;
  offers: Array<{ status: string; count: number }>;
}

export interface DelayClassification {
  delay_reason: DelayReason;
  evidence: string;
}

export interface SupportResponse {
  answer: string;
  order_id: string;
  status: OrderStatus;
  delay_reason: DelayReason;
  eta_seconds: number | null;
}

export interface SupportToolExecutor {
  execute(
    name: string,
    args: Record<string, unknown>,
    actor: OrderActor,
    requestedOrderId: string,
  ): Promise<unknown>;
}

export interface SupportProvider {
  consult(input: {
    question: string;
    orderId: string;
    executor: SupportToolExecutor;
    actor: OrderActor;
  }): Promise<void>;
}
