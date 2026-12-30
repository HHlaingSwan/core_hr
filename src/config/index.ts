import * as dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const DEFAULT_DATABASE_URL =
  "postgres://postgres:postgrespassword@localhost:5432/workhub";
const DEFAULT_JWT_SECRET =
  "super_secret_jwt_key_omni_hr_development_2026_replace_in_prod";
const DEFAULT_JWT_REFRESH_SECRET =
  "super_secret_refresh_key_omni_hr_development_2026_replace_in_prod";

const emptyToUndefined = (val: unknown) =>
  typeof val === "string" && val.trim() === "" ? undefined : val;

const envSchema = z
  .object({
    PORT: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(65535).default(5050)
    ),
    HOST: z.preprocess(emptyToUndefined, z.string().min(1).default("0.0.0.0")),
    NODE_ENV: z.preprocess(
      emptyToUndefined,
      z.string().min(1).default("development")
    ),
    DATABASE_URL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    DB_PREPARE: z.preprocess(
      emptyToUndefined,
      z.enum(["true", "false"]).optional()
    ),
    REDIS_URL: z.preprocess(
      emptyToUndefined,
      z.string().min(1).default("redis://localhost:6379")
    ),
    JWT_SECRET: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    JWT_REFRESH_SECRET: z.preprocess(
      emptyToUndefined,
      z.string().min(1).optional()
    ),
    GPS_CHECK: z.string().optional(),
    WIFI_IP_CHECK: z.string().optional(),
    APP_TIMEZONE: z.preprocess(
      emptyToUndefined,
      z.string().min(1).default("Asia/Yangon")
    ),
    CORS_ORIGINS: z.string().optional(),
    ACTIVITY_LOG_RETENTION_DAYS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(7).max(3650).default(90)
    ),
    AUDIT_LOG_RETENTION_DAYS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(30).max(3650).default(365)
    ),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === "production") {
      if (
        !env.DATABASE_URL ||
        env.DATABASE_URL === DEFAULT_DATABASE_URL ||
        env.DATABASE_URL.includes("your_secure_db_password_here")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["DATABASE_URL"],
          message:
            "DATABASE_URL must be explicitly configured with a non-default value in production.",
        });
      }

      if (
        !env.JWT_SECRET ||
        env.JWT_SECRET === DEFAULT_JWT_SECRET ||
        env.JWT_SECRET === "replace_with_a_secure_jwt_secret_in_production"
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["JWT_SECRET"],
          message:
            "JWT_SECRET must be explicitly configured with a non-default value in production.",
        });
      }
    }
  });

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const formatted = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "ENV"}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid environment configuration: ${formatted}`);
}

const env = parsed.data;

const corsOrigins = (env.CORS_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

export const config = {
  port: env.PORT,
  host: env.HOST,
  nodeEnv: env.NODE_ENV,
  databaseUrl: env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
  dbPrepare: env.DB_PREPARE !== undefined ? env.DB_PREPARE === "true" : undefined,
  redisUrl: env.REDIS_URL,
  jwtSecret: env.JWT_SECRET ?? DEFAULT_JWT_SECRET,
  jwtRefreshSecret: env.JWT_REFRESH_SECRET ?? DEFAULT_JWT_REFRESH_SECRET,
  gpsCheck: env.GPS_CHECK === "true",
  wifiIpCheck: env.WIFI_IP_CHECK === "true",
  appTimezone: env.APP_TIMEZONE,
  corsOrigins,
  activityLogRetentionDays: env.ACTIVITY_LOG_RETENTION_DAYS,
  auditLogRetentionDays: env.AUDIT_LOG_RETENTION_DAYS,
};
