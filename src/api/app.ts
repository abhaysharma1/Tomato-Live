import express, { type Express, type Request } from "express";
import { pinoHttp } from "pino-http";
import swaggerUi from "swagger-ui-express";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Environment } from "../config/env.js";
import { createErrorHandler, notFoundHandler } from "../shared/http/errors.js";
import { openApiDocument } from "./openapi.js";
import { authRoutes } from "../features/auth/routes.js";
import { orderRoutes } from "../features/orders/routes.js";
import { paymentRoutes } from "../features/payments/routes.js";
import { locationRoutes } from "../features/locations/routes.js";
import { dispatchRoutes } from "../features/dispatch/routes.js";
import { TrackingHub } from "../features/tracking/hub.js";
import { trackingRoutes } from "../features/tracking/routes.js";
import { supportRoutes } from "../features/support/routes.js";

interface RequestWithRawBody extends Request {
  rawBody?: Buffer;
}

export interface AppDependencies {
  env: Environment;
  pool: Pool;
  locationRedis: Redis;
  logger: Logger;
}

export function createApp({
  env,
  pool,
  locationRedis,
  logger,
}: AppDependencies): Express {
  const app = express();
  const trackingHub = new TrackingHub(locationRedis);
  app.locals["trackingHub"] = trackingHub;
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.use(
    pinoHttp({
      logger,
      genReqId: (request, response) => {
        const incoming = request.headers["x-request-id"];
        const requestId =
          typeof incoming === "string" &&
          /^[A-Za-z0-9._:-]{1,128}$/.test(incoming)
            ? incoming
            : crypto.randomUUID();
        response.setHeader("x-request-id", requestId);
        return requestId;
      },
      customProps: (request) => ({ request_id: request.id }),
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "req.headers.x-signature",
          "req.rawBody",
          "req.body.password",
          "req.body.token",
          "req.body.delivery_location",
        ],
        censor: "[REDACTED]",
      },
    }),
  );

  app.use(
    express.json({
      limit: "256kb",
      verify: (request, _response, body) => {
        const target = request as RequestWithRawBody;
        if ((request.url ?? "").split("?")[0] === "/api/payments/webhook") {
          target.rawBody = Buffer.from(body);
        }
      },
    }),
  );

  app.get("/health", (_request, response) => {
    response.status(200).json({ status: "ok" });
  });

  app.get("/ready", async (_request, response) => {
    try {
      await Promise.all([pool.query("SELECT 1"), locationRedis.ping()]);
      response.status(200).json({ status: "ready" });
    } catch {
      response.status(503).json({ status: "not_ready" });
    }
  });

  app.get("/docs/openapi.json", (_request, response) =>
    response.json(openApiDocument),
  );
  app.use("/api", authRoutes(pool, env));
  app.use("/api/orders", orderRoutes(pool, env));
  app.use("/api/orders", trackingRoutes(pool, locationRedis, env, trackingHub));
  app.use("/api/support", supportRoutes(pool, locationRedis, env, logger));
  app.use("/api/payments", paymentRoutes(pool, env));
  app.use("/api/riders", locationRoutes(locationRedis, env));
  app.use(
    "/api/riders",
    dispatchRoutes(pool, env, logger, locationRedis, {
      enabled: env.RATE_LIMIT_ENABLED,
      requests: env.RATE_LIMIT_ACTOR_REQUESTS,
      windowMs: env.RATE_LIMIT_WINDOW_SECONDS * 1000,
    }),
  );
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiDocument));
  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  if (env.NODE_ENV === "test") {
    app.disable("etag");
  }
  return app;
}
