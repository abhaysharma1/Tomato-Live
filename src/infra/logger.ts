import pino from "pino";
import type { Environment } from "../config/env.js";

const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers.x-signature",
  "req.rawBody",
  "rawBody",
  "password",
  "token",
  "access_token",
  "refresh_token",
  "secret",
  "webhook_signature",
  "delivery_location",
  "customer_location",
  "*.delivery_location",
  "*.customer_location",
];

export function createLogger(env: Environment): pino.Logger {
  return pino({
    level: env.LOG_LEVEL,
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    base: { service: "tomato-live" },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}
