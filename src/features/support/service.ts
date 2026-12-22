import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Environment } from "../../config/env.js";
import { AppError } from "../../shared/http/errors.js";
import { getTrackingSnapshot } from "../tracking/service.js";
import { canViewOrder, findOrder } from "../orders/repository.js";
import type { OrderActor } from "../orders/types.js";
import { GeminiSupportProvider } from "./gemini-provider.js";
import {
  findAuthorizedDispatchDetails,
  findAuthorizedSupportOrder,
} from "./repository.js";
import type {
  AskSupportInput,
  DelayClassification,
  DelayReason,
  SupportDispatchDetails,
  SupportOrderDetails,
  SupportProvider,
  SupportResponse,
  SupportToolExecutor,
  SupportTrackingDetails,
} from "./types.js";

export class SupportService {
  private readonly provider: SupportProvider | undefined;
  private readonly executor: SupportToolExecutor;

  constructor(
    private readonly pool: Pool,
    private readonly redis: Redis,
    private readonly env: Environment,
    private readonly logger: Logger,
    provider?: SupportProvider,
  ) {
    this.provider =
      provider ??
      (env.GEMINI_API_KEY
        ? new GeminiSupportProvider(env.GEMINI_API_KEY, env.GEMINI_MODEL)
        : undefined);
    this.executor = {
      execute: (name, args, actor, orderId): Promise<unknown> =>
        this.executeTool(name, args, actor, orderId),
    };
  }

  async ask(
    input: AskSupportInput,
    actor: OrderActor,
    requestId: string,
  ): Promise<SupportResponse> {
    const startedAt = Date.now();
    const order = await this.getOrderDetails(input.order_id, actor);
    const tracking = order.rider_assigned
      ? await this.getRiderTracking(input.order_id, actor)
      : null;
    const dispatch = await this.getDispatchDetails(input.order_id, actor);
    const classification = await this.classifyDelay(
      input.order_id,
      actor,
      order,
      tracking,
      dispatch,
    );

    let providerOutcome = "not_configured";
    if (this.provider) {
      try {
        await this.provider.consult({
          question: input.question,
          orderId: input.order_id,
          executor: this.executor,
          actor,
        });
        providerOutcome = "completed";
      } catch (error) {
        providerOutcome = "fallback";
        this.logger.warn(
          {
            request_id: requestId,
            order_id: input.order_id,
            outcome: "provider_fallback",
            error_code: errorCode(error),
            elapsed_ms: Date.now() - startedAt,
          },
          "support provider failed; using deterministic response",
        );
      }
    }
    const response: SupportResponse = {
      answer: renderFactualAnswer(order, tracking, classification),
      order_id: order.order_id,
      status: order.status,
      delay_reason: classification.delay_reason,
      eta_seconds: tracking?.eta_seconds ?? null,
    };
    this.logger.info(
      {
        request_id: requestId,
        order_id: input.order_id,
        outcome: providerOutcome,
        delay_reason: classification.delay_reason,
        elapsed_ms: Date.now() - startedAt,
      },
      "support request completed",
    );
    return response;
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    actor: OrderActor,
    requestedOrderId: string,
  ): Promise<unknown> {
    const orderId = args["order_id"];
    if (orderId !== requestedOrderId) {
      throw new AppError(403, "FORBIDDEN", "Order access is not permitted");
    }
    switch (name) {
      case "get_order_details":
        return this.getOrderDetails(requestedOrderId, actor);
      case "get_rider_tracking":
        return this.getRiderTracking(requestedOrderId, actor);
      case "get_dispatch_details":
        return this.getDispatchDetails(requestedOrderId, actor);
      case "classify_delay":
        return this.classifyDelay(requestedOrderId, actor);
      default:
        throw new AppError(
          400,
          "UNKNOWN_SUPPORT_TOOL",
          "Support tool is invalid",
        );
    }
  }

  private getOrderDetails(
    orderId: string,
    actor: OrderActor,
  ): Promise<SupportOrderDetails> {
    return findAuthorizedSupportOrder(this.pool, orderId, actor);
  }

  private async getRiderTracking(
    orderId: string,
    actor: OrderActor,
  ): Promise<SupportTrackingDetails> {
    const order = await findOrder(this.pool, orderId);
    if (!order) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order was not found");
    }
    if (!canViewOrder(order, actor)) {
      throw new AppError(403, "FORBIDDEN", "Order access is not permitted");
    }
    const snapshot = await getTrackingSnapshot(
      this.pool,
      this.redis,
      orderId,
      actor,
      this.env.ETA_ROAD_MULTIPLIER,
      this.env.ETA_AVERAGE_SPEED_KPH,
    );
    return {
      status: snapshot.status as SupportTrackingDetails["status"],
      stale: snapshot.stale,
      rider_location_available: snapshot.rider_location !== null,
      eta_seconds: snapshot.eta_seconds,
    };
  }

  private getDispatchDetails(
    orderId: string,
    actor: OrderActor,
  ): Promise<SupportDispatchDetails> {
    return findAuthorizedDispatchDetails(this.pool, orderId, actor);
  }

  private async classifyDelay(
    orderId: string,
    actor: OrderActor,
    knownOrder?: SupportOrderDetails,
    knownTracking?: SupportTrackingDetails | null,
    knownDispatch?: SupportDispatchDetails,
  ): Promise<DelayClassification> {
    const [order, dispatch] = await Promise.all([
      knownOrder
        ? Promise.resolve(knownOrder)
        : this.getOrderDetails(orderId, actor),
      knownDispatch
        ? Promise.resolve(knownDispatch)
        : this.getDispatchDetails(orderId, actor),
    ]);
    const tracking =
      knownTracking !== undefined
        ? knownTracking
        : order.rider_assigned
          ? await this.getRiderTracking(orderId, actor)
          : null;
    const now = Date.now();
    const ageSeconds = (timestamp: string | null): number =>
      timestamp ? Math.max(0, (now - Date.parse(timestamp)) / 1000) : 0;

    if (order.payment_status !== "SUCCEEDED") {
      return result("PAYMENT_PENDING", "Payment has not succeeded.");
    }
    if (order.status === "DELIVERED") {
      return result("ON_SCHEDULE", "Order is already delivered.");
    }
    if (order.status === "CANCELLED") {
      return result(
        "UNKNOWN",
        "Order is cancelled; no active delivery is tracked.",
      );
    }
    if (
      (order.status === "PLACED" &&
        ageSeconds(order.created_at) >=
          this.env.SUPPORT_RESTAURANT_DELAY_SECONDS) ||
      (order.status === "ACCEPTED" &&
        ageSeconds(order.accepted_at) >=
          this.env.SUPPORT_RESTAURANT_DELAY_SECONDS)
    ) {
      return result(
        "RESTAURANT_DELAY",
        "The order has exceeded the configured restaurant-stage threshold.",
      );
    }
    if (order.status === "PLACED" || order.status === "ACCEPTED") {
      return result(
        "ON_SCHEDULE",
        "The restaurant-stage duration is within the configured threshold.",
      );
    }
    if (order.status === "READY" && !order.rider_assigned) {
      const hasRecordedNoCandidate = dispatch.attempts.some(
        (attempt) =>
          attempt.reason_code === "NO_FRESH_CANDIDATE" ||
          attempt.reason_code === "RIDER_AT_CAPACITY",
      );
      if (
        dispatch.dispatch_status === "EXHAUSTED" ||
        (hasRecordedNoCandidate &&
          ageSeconds(order.ready_at) >= this.env.SUPPORT_NO_RIDER_DELAY_SECONDS)
      ) {
        return result(
          "NO_RIDER_AVAILABLE",
          "The order is ready and has no rider assignment; dispatch records no eligible rider.",
        );
      }
      return result(
        "ON_SCHEDULE",
        "The order is ready and dispatch has not recorded a prolonged rider shortage.",
      );
    }
    if (order.rider_assigned && tracking?.stale) {
      if (tracking.rider_location_available) {
        return result(
          "RIDER_OFFLINE",
          "The assigned rider's last location is older than the online freshness window.",
        );
      }
      if (
        ageSeconds(dispatch.rider_assigned_at) >=
        this.env.SUPPORT_RIDER_RESPONSE_SECONDS
      ) {
        return result(
          "RIDER_NOT_RESPONDING",
          "The assigned rider has not produced a location record within the configured response threshold.",
        );
      }
    }
    if (
      order.status === "PICKED_UP" &&
      ageSeconds(order.picked_up_at) >= this.env.SUPPORT_DELIVERY_DELAY_SECONDS
    ) {
      return result(
        "DELIVERY_DELAY",
        "The pickup-to-delivery duration exceeds the configured delivery threshold.",
      );
    }
    if (tracking && !tracking.stale) {
      return result("ON_SCHEDULE", "A fresh rider location is available.");
    }
    return result(
      "UNKNOWN",
      "Available order records do not establish a delay classification.",
    );
  }
}

function result(
  delay_reason: DelayReason,
  evidence: string,
): DelayClassification {
  return { delay_reason, evidence };
}

function renderFactualAnswer(
  order: SupportOrderDetails,
  tracking: SupportTrackingDetails | null,
  classification: DelayClassification,
): string {
  if (order.status === "DELIVERED") {
    return `Order ${order.order_id} is delivered.`;
  }
  if (order.status === "CANCELLED") {
    return `Order ${order.order_id} is cancelled.`;
  }
  switch (classification.delay_reason) {
    case "PAYMENT_PENDING":
      return "Payment is not recorded as successful, so restaurant acceptance has not been confirmed.";
    case "RESTAURANT_DELAY":
      return (
        "The order has exceeded the configured restaurant-stage threshold; the recorded status is " +
        `${order.status}.`
      );
    case "NO_RIDER_AVAILABLE":
      return "The order is ready, but no rider is assigned; dispatch records no eligible rider.";
    case "RIDER_NOT_RESPONDING":
      return "A rider is assigned, but no rider location has been recorded within the configured response threshold.";
    case "RIDER_OFFLINE":
      return "A rider is assigned, but the latest recorded location is stale; an ETA is unavailable.";
    case "DELIVERY_DELAY":
      return `The recorded pickup-to-delivery duration exceeds the configured threshold.${etaSentence(tracking)}`;
    case "ON_SCHEDULE":
      return `The recorded order status is ${order.status}.${etaSentence(tracking)}`;
    case "UNKNOWN":
      return `The recorded order status is ${order.status}; available records do not establish a more specific delay reason.${etaSentence(tracking)}`;
  }
}

function etaSentence(tracking: SupportTrackingDetails | null): string {
  if (!tracking || tracking.eta_seconds === null) return "";
  return ` Approximate ETA: ${tracking.eta_seconds} seconds.`;
}

function errorCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return `HTTP_${error.status}`;
  }
  return "GEMINI_PROVIDER_ERROR";
}
