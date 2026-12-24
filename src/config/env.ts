import "dotenv/config";
import { z } from "zod";

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    HOST: z.string().min(1).default("0.0.0.0"),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    DATABASE_URL: z
      .string()
      .url()
      .default("postgres://tomato:tomato_dev_only@localhost:5432/tomato_live"),
    REDIS_LOCATION_URL: z.string().url().default("redis://localhost:6379/0"),
    REDIS_QUEUE_URL: z.string().url().default("redis://localhost:6380/0"),
    ENABLE_EVAL_ENDPOINTS: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    JWT_SECRET: z
      .string()
      .min(32)
      .default("local-development-jwt-secret-change-me-32"),
    JWT_ISSUER: z.string().min(1).default("tomato-live"),
    JWT_AUDIENCE: z.string().min(1).default("tomato-live-api"),
    PAYMENT_WEBHOOK_SECRET: z.string().default(""),
    PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(3600)
      .default(300),
    DISPATCH_RIDER_COOLDOWN_SECONDS: z.coerce
      .number()
      .int()
      .min(0)
      .max(86_400)
      .default(60),
    DISPATCH_WORKER_CONCURRENCY: z.coerce
      .number()
      .int()
      .min(1)
      .max(50)
      .default(1),
    OFFER_EXPIRY_WORKER_CONCURRENCY: z.coerce
      .number()
      .int()
      .min(1)
      .max(50)
      .default(1),
    RATE_LIMIT_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
    RATE_LIMIT_ACTOR_REQUESTS: z.coerce
      .number()
      .int()
      .min(20)
      .max(10_000)
      .default(120),
    RATE_LIMIT_WINDOW_SECONDS: z.coerce
      .number()
      .int()
      .min(10)
      .max(3600)
      .default(60),
    RATE_LIMIT_LOCATION_REQUESTS: z.coerce
      .number()
      .int()
      .min(12)
      .max(10_000)
      .default(30),
    ETA_ROAD_MULTIPLIER: z.coerce.number().finite().min(1).max(3).default(1.3),
    ETA_AVERAGE_SPEED_KPH: z.coerce
      .number()
      .finite()
      .min(5)
      .max(80)
      .default(25),
    LLM_PROVIDER: z.enum(["nvidia-nim"]).default("nvidia-nim"),
    NVIDIA_API_KEY: z.string().default(""),
    NVIDIA_NIM_MODEL: z.string().min(1).default("qwen/qwen4-35b-a3b"),
    SUPPORT_RESTAURANT_DELAY_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(86_400)
      .default(900),
    SUPPORT_NO_RIDER_DELAY_SECONDS: z.coerce
      .number()
      .int()
      .min(30)
      .max(86_400)
      .default(120),
    SUPPORT_DELIVERY_DELAY_SECONDS: z.coerce
      .number()
      .int()
      .min(300)
      .max(86_400)
      .default(1800),
    SUPPORT_RIDER_RESPONSE_SECONDS: z.coerce
      .number()
      .int()
      .min(30)
      .max(3600)
      .default(120),
  })
  .superRefine((env, context) => {
    if (env.NODE_ENV === "production" && env.JWT_SECRET.startsWith("local-")) {
      context.addIssue({
        code: "custom",
        path: ["JWT_SECRET"],
        message: "must be explicitly configured in production",
      });
    }
    if (env.NODE_ENV === "production" && env.ENABLE_EVAL_ENDPOINTS) {
      context.addIssue({
        code: "custom",
        path: ["ENABLE_EVAL_ENDPOINTS"],
        message: "must be disabled in production",
      });
    }
    if (
      env.NODE_ENV === "production" &&
      env.PAYMENT_WEBHOOK_SECRET.length === 0
    ) {
      context.addIssue({
        code: "custom",
        path: ["PAYMENT_WEBHOOK_SECRET"],
        message: "is required in production",
      });
    }
  });

export type Environment = z.infer<typeof envSchema>;

export function loadEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): Environment {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const details = result.error.issues
      .map(
        (issue) => `${issue.path.join(".") || "environment"}: ${issue.message}`,
      )
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return result.data;
}
