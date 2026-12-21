import { createHmac, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import type { Pool } from "pg";
import type { Environment } from "../../config/env.js";
import { AppError } from "../../shared/http/errors.js";
import { PaymentsService } from "./service.js";

const webhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.literal("payment.succeeded"),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
});

export function paymentRoutes(pool: Pool, env: Environment): Router {
  const router = Router();
  const service = new PaymentsService(pool);

  router.post("/webhook", async (request, response) => {
    if (!env.PAYMENT_WEBHOOK_SECRET) {
      throw new AppError(
        503,
        "PAYMENT_WEBHOOK_NOT_CONFIGURED",
        "Payment webhook is not configured",
      );
    }
    const rawBody = (request as typeof request & { rawBody?: Buffer }).rawBody;
    if (!rawBody) {
      throw new AppError(
        400,
        "RAW_BODY_REQUIRED",
        "Raw webhook body is unavailable",
      );
    }
    verifySignature(
      request.header("x-signature"),
      rawBody,
      env.PAYMENT_WEBHOOK_SECRET,
      env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
    );
    const parsed = webhookSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        400,
        "INVALID_WEBHOOK",
        "Payment webhook body is invalid",
      );
    }
    const result = await service.processSucceededEvent(parsed.data, rawBody);
    request.log.info(
      {
        order_id: result.orderId,
        provider_event_id: parsed.data.id,
        outcome: "payment_processed",
      },
      "payment webhook processed",
    );
    response.status(200).json({ received: true });
  });

  return router;
}

function verifySignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  toleranceSeconds: number,
): void {
  const match = header?.match(/^t=(\d{1,12}),v1=([0-9a-fA-F]{64})$/);
  if (!match?.[1] || !match[2]) {
    throw new AppError(
      401,
      "INVALID_SIGNATURE",
      "Payment signature is invalid",
    );
  }
  const timestamp = Number(match[1]);
  const now = Math.floor(Date.now() / 1000);
  if (
    !Number.isSafeInteger(timestamp) ||
    Math.abs(now - timestamp) > toleranceSeconds
  ) {
    throw new AppError(
      401,
      "STALE_SIGNATURE",
      "Payment signature timestamp is outside the allowed window",
    );
  }
  const signedPayload = Buffer.concat([Buffer.from(`${match[1]}.`), rawBody]);
  const expected = createHmac("sha256", secret).update(signedPayload).digest();
  const received = Buffer.from(match[2], "hex");
  if (
    received.length !== expected.length ||
    !timingSafeEqual(received, expected)
  ) {
    throw new AppError(
      401,
      "INVALID_SIGNATURE",
      "Payment signature is invalid",
    );
  }
}
