import Fastify from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import { ZodError } from "zod";
import { config } from "./config/index.js";
import { client } from "./db/index.js";
import { redis, isRedisAvailable } from "./db/redis.js";
import { AppError } from "./utils/errors.js";

import { authRoutes } from "./modules/auth/auth.routes.js";
import { employeesRoutes } from "./modules/employees/employees.routes.js";
import { attendanceRoutes } from "./modules/attendance/attendance.routes.js";
import {
  auditLogsRoutes,
  leavesRoutes,
} from "./modules/leaves/leaves.routes.js";
import { payrollRoutes } from "./modules/payroll/payroll.routes.js";
import { announcementsRoutes } from "./modules/announcements/announcements.routes.js";
import { platformRoutes } from "./modules/platform/platform.routes.js";
import { claimsRoutes } from "./modules/claims/claims.routes.js";
import { rolesRoutes } from "./modules/roles/roles.routes.js";
import { notificationsRoutes } from "./modules/notifications/notifications.routes.js";
import { departmentsRoutes } from "./modules/departments/departments.routes.js";
import { homeRoutes } from "./modules/home/home.routes.js";
import { activityLogsRoutes } from "./modules/activity-logs/activity-logs.routes.js";
import { idempotencyPreHandler, saveIdempotencyRecord } from "./middleware/idempotency.js";
import {
  classifyActivitySensitivity,
  describeAuditedApiAction,
  extractModuleFromPath,
  recordActivityLogs,
} from "./services/activity-log.service.js";

function isStrictAuthRoute(url: string): boolean {
  const path = url.split("?")[0];
  return path === "/api/auth/login" || path === "/api/auth/register-org";
}

function getNormalizedEmailFromBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const email = (body as { email?: unknown }).email;
  if (typeof email !== "string") return null;
  const normalized = email.trim().toLowerCase();
  return normalized ? normalized.slice(0, 120) : null;
}

export function buildApp() {
  const app = Fastify({
    trustProxy: true,
    bodyLimit: 8 * 1024 * 1024, // 8 MiB to support up to 5MB base64 image payloads
    logger: {
      level: config.nodeEnv === "development" ? "info" : "warn",
    },
  });

  const isProduction = config.nodeEnv === "production";

  if (isProduction && config.corsOrigins.length === 0) {
    app.log.warn(
      "CORS_ORIGINS is empty in production; falling back to permissive origin reflection. Set CORS_ORIGINS to restrict browser origins."
    );
  }

  // CORS - tightened in production, open in development/test
  app.register(cors, {
    origin: isProduction
      ? (origin, callback) => {
          // Allow requests without an Origin header (mobile apps, curl, healthchecks)
          if (!origin) {
            callback(null, true);
            return;
          }
          // Safe fallback when CORS_ORIGINS is not configured in production
          if (config.corsOrigins.length === 0) {
            callback(null, true);
            return;
          }
          callback(null, config.corsOrigins.includes(origin));
        }
      : true,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });

  // Security Headers
  app.register(helmet, {
    contentSecurityPolicy: false,
  });

  // JWT Plugin
  app.register(jwt, {
    secret: config.jwtSecret,
  });

  // Rate Limiting (per-user 1000 req/min; login/register-org 50 req/min per IP+email)
  app.register(rateLimit, {
    global: true,
    hook: "preHandler",
    max: (req) => (isStrictAuthRoute(req.url) ? 50 : 1000),
    timeWindow: "1 minute",
    keyGenerator: (req) => {
      if (isStrictAuthRoute(req.url)) {
        const email = getNormalizedEmailFromBody(req.body);
        return email ? `auth:${req.ip}:${email}` : `auth:${req.ip}`;
      }

      const authHeader = req.headers.authorization;
      if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
        const token = authHeader.slice(7).trim();
        if (token) {
          try {
            const payload = app.jwt.verify<{ userId?: string }>(token);
            if (payload?.userId) {
              return `user:${payload.userId}`;
            }
          } catch {
            // Invalid/expired token falls back to IP bucket
          }
        }
      }

      return `ip:${req.ip}`;
    },
    allowList: (req) => req.url.split("?")[0] === "/health",
    skipOnError: true,
    ...(isRedisAvailable() ? { redis } : {}),
  });

  // Enterprise Idempotency Hooks
  app.addHook("preHandler", idempotencyPreHandler);
  app.addHook("onSend", saveIdempotencyRecord);

  // Unified Activity & Sensitive Function Logger (DB + daily YYYY/Mon/DD log files)
  app.addHook("onResponse", (request, reply, done) => {
    const method = request.method.toUpperCase();
    const cleanPath = request.url.split("?")[0];
    const isForbiddenAttempt = reply.statusCode === 403;

    if (method === "OPTIONS" || method === "HEAD" || cleanPath === "/health") {
      done();
      return;
    }

    // Always capture 403 Forbidden security violations (even on GET probes to /api/audit-logs, /api/roles, etc.)
    if (!isForbiddenAttempt) {
      if (
        (method === "GET" && !cleanPath.includes("/export")) ||
        cleanPath.startsWith("/api/activity-logs") ||
        cleanPath.startsWith("/api/audit-logs") ||
        cleanPath.startsWith("/api/leaves/audit-logs") ||
        cleanPath === "/api/auth/refresh" ||
        cleanPath === "/api/auth/login" ||
        cleanPath.startsWith("/api/notifications")
      ) {
        done();
        return;
      }

      // Skip routes that already persist dedicated rows in leave_audit_logs or attendance_audit_logs
      const rp = request.routeOptions?.url || cleanPath;
      if (
        rp === "/api/leaves" ||
        rp === "/api/leaves/" ||
        rp === "/api/leaves/:id/review" ||
        cleanPath.startsWith("/api/attendance/punch") ||
        cleanPath.startsWith("/api/attendance/clock") ||
        cleanPath.startsWith("/api/attendance/manual-override") ||
        cleanPath.startsWith("/api/attendance/bulk-override") ||
        cleanPath.startsWith("/api/attendance/regularize") ||
        cleanPath.startsWith("/api/attendance/outsite")
      ) {
        done();
        return;
      }

      if (reply.statusCode >= 400) {
        done();
        return;
      }
    }

    const routePattern = request.routeOptions?.url || cleanPath;

    const moduleName = extractModuleFromPath(cleanPath);
    const derived = describeAuditedApiAction(method, routePattern, cleanPath, reply.statusCode);
    const sensitivity = derived
      ? "sensitive"
      : classifyActivitySensitivity({
          action: `${method} ${cleanPath}`,
          module: moduleName,
          pagePath: cleanPath,
        });

    if (sensitivity === "sensitive") {
      const actor = (request as { user?: { userId?: string; email?: string; role?: string; orgId?: string } }).user;
      const userAgent =
        typeof request.headers["user-agent"] === "string"
          ? request.headers["user-agent"]
          : null;

      void recordActivityLogs({
        orgId: actor?.orgId ?? null,
        actorId: actor?.userId ?? null,
        actorEmail: actor?.email ?? null,
        actorRole: actor?.role ?? null,
        source: "api_call",
        sensitivity,
        module: moduleName,
        action: derived?.action ?? `${method} ${routePattern}`,
        buttonLabel: derived?.summary ?? `${method} ${cleanPath}`,
        pagePath: cleanPath,
        httpMethod: method,
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
        ipAddress: request.ip || null,
        userAgent,
      });
    }

    done();
  });

  // Healthcheck endpoint with live PostgreSQL & Redis status
  app.get("/health", async (_request, reply) => {
    let dbStatus: "up" | "down" = "down";
    try {
      await client`SELECT 1`;
      dbStatus = "up";
    } catch {
      dbStatus = "down";
    }

    const redisStatus: "up" | "down" = isRedisAvailable() ? "up" : "down";
    const status: "ok" | "degraded" =
      dbStatus === "up" && redisStatus === "up" ? "ok" : "degraded";

    const payload = {
      status,
      db: dbStatus,
      redis: redisStatus,
      timestamp: new Date().toISOString(),
    };

    if (dbStatus === "down") {
      return reply.status(503).send(payload);
    }

    return reply.status(200).send(payload);
  });

  // Register Feature Route Modules under /api
  app.register(authRoutes, { prefix: "/api/auth" });
  app.register(employeesRoutes, { prefix: "/api/employees" });
  app.register(attendanceRoutes, { prefix: "/api/attendance" });
  app.register(leavesRoutes, { prefix: "/api/leaves" });
  app.register(auditLogsRoutes, { prefix: "/api" });
  app.register(payrollRoutes, { prefix: "/api/payroll" });
  app.register(announcementsRoutes, { prefix: "/api/announcements" });
  app.register(platformRoutes, { prefix: "/api/platform" });
  app.register(claimsRoutes, { prefix: "/api/claims" });
  app.register(rolesRoutes, { prefix: "/api" });
  app.register(notificationsRoutes, { prefix: "/api/notifications" });
  app.register(departmentsRoutes, { prefix: "/api/departments" });
  app.register(homeRoutes, { prefix: "/api/home" });
  app.register(activityLogsRoutes, { prefix: "/api/activity-logs" });

  // Centralized Error Handler
  app.setErrorHandler((error: unknown, request, reply) => {
    request.log.error(error);

    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        statusCode: error.statusCode,
        code: error.code,
        error: error.name,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
    }

    if (error instanceof ZodError) {
      const issues = error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
        code: issue.code,
      }));
      return reply.status(400).send({
        statusCode: 400,
        code: "VALIDATION_ERROR",
        error: "ValidationError",
        message: "Request validation failed.",
        details: issues,
      });
    }

    const anyErr = (error ?? {}) as Record<string, any>;
    const dbErr = (anyErr.cause ?? anyErr) as Record<string, any>;
    const pgCode = dbErr.code || anyErr.code;
    let statusCode: number = typeof anyErr.statusCode === "number" ? anyErr.statusCode : 500;
    let message: string = anyErr.message || "An unexpected error occurred.";
    let details: unknown = isProduction ? undefined : dbErr.detail || anyErr.detail;

    // PostgreSQL & Drizzle specific error extraction
    if (pgCode === "23505") {
      statusCode = 409;
      message =
        !isProduction && details
          ? `Database Unique Constraint Violation: ${details}`
          : "A record with this unique identifier or email already exists in the database.";
    } else if (pgCode === "23503") {
      statusCode = 400;
      message =
        !isProduction && details
          ? `Database Foreign Key Violation: ${details}`
          : "Referenced relationship or parent record does not exist.";
    } else if (pgCode === "23502") {
      statusCode = 400;
      const col = dbErr.column || anyErr.column || "required column";
      message = isProduction
        ? "A required field is missing."
        : `Database Required Field Missing: '${col}' cannot be null.`;
    } else if (
      pgCode === "ECONNREFUSED" ||
      (typeof anyErr.message === "string" && anyErr.message.includes("connect ECONNREFUSED"))
    ) {
      statusCode = 503;
      message = isProduction
        ? "Service temporarily unavailable."
        : "Database connection error: Unable to reach PostgreSQL server.";
    } else if (anyErr.validation) {
      statusCode = 400;
      message = anyErr.message || "Invalid request payload format.";
    } else if (statusCode >= 500) {
      if (isProduction) {
        message = "Internal Server Error";
        details = undefined;
      } else if (details) {
        message = `${message} (${details})`;
      }
    }

    return reply.status(statusCode).send({
      statusCode,
      error:
        statusCode >= 500
          ? "Internal Server Error"
          : anyErr.name || "Bad Request",
      message,
      ...(details !== undefined ? { details } : {}),
    });
  });

  return app;
}
