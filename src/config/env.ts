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
    EVAL_ENDPOINTS_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    PAYMENT_WEBHOOK_SECRET: z.string().default(""),
  })
  .superRefine((env, context) => {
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
