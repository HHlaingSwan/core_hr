import type { FastifyPluginAsync } from "fastify";
import { and, desc, eq, gte, lt } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index.js";
import { activityLogs } from "../../db/schema/activity-logs.js";
import {
  authenticate,
  authorizeRoleOrPermission,
} from "../../middleware/auth.js";
import {
  classifyActivitySensitivity,
  recordActivityLogs,
} from "../../services/activity-log.service.js";

const clickEventSchema = z.object({
  action: z.string().trim().min(1).max(200),
  buttonLabel: z.string().trim().max(200).optional(),
  pagePath: z.string().trim().max(300).optional(),
  module: z.string().trim().max(80).optional(),
  resourceType: z.string().trim().max(100).optional(),
  resourceId: z.string().trim().max(120).optional(),
  sensitivity: z.enum(["sensitive", "standard"]).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  occurredAt: z.string().datetime().optional(),
});

const batchClicksSchema = z.object({
  events: z.array(clickEventSchema).min(1).max(50),
});

const queryLogsSchema = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  sensitivity: z.enum(["sensitive", "standard"]).optional(),
  source: z.enum(["ui_click", "api_call"]).optional(),
  module: z.string().trim().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const activityLogsRoutes: FastifyPluginAsync = async (app) => {
  // 1. Batch ingest UI button / function click events (authenticated users)
  app.post(
    "/clicks",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const parsed = batchClicksSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          message: "Invalid activity click payload",
          issues: parsed.error.issues,
        });
      }

      const actor = request.user;
      const ipAddress = request.ip || null;
      const userAgent =
        typeof request.headers["user-agent"] === "string"
          ? request.headers["user-agent"]
          : null;

      const entries = parsed.data.events.map((ev) => {
        const inferredModule =
          ev.module ||
          ev.pagePath?.split("?")[0].split("/").filter(Boolean)[0] ||
          "ui";

        const sensitivity =
          ev.sensitivity ??
          classifyActivitySensitivity({
            action: ev.action,
            module: inferredModule,
            buttonLabel: ev.buttonLabel,
            pagePath: ev.pagePath,
            resourceType: ev.resourceType,
          });

        return {
          orgId: actor.orgId ?? null,
          actorId: actor.userId,
          actorEmail: actor.email,
          actorRole: actor.role,
          source: "ui_click" as const,
          sensitivity,
          module: inferredModule,
          action: ev.action,
          resourceType: ev.resourceType ?? null,
          resourceId: ev.resourceId ?? null,
          buttonLabel: ev.buttonLabel ?? null,
          pagePath: ev.pagePath ?? null,
          httpMethod: null,
          statusCode: null,
          durationMs: null,
          ipAddress,
          userAgent,
          metadata: ev.metadata ?? null,
          createdAt: ev.occurredAt ? new Date(ev.occurredAt) : new Date(),
        };
      });

      const sensitiveEntries = entries.filter(
        (entry) => entry.sensitivity === "sensitive",
      );

      if (sensitiveEntries.length > 0) {
        await recordActivityLogs(sensitiveEntries);
      }

      return reply.status(201).send({ recorded: sensitiveEntries.length });
    },
  );

  // 2. Query recorded activity logs (Admin / HR / C-Level / Superadmin with audit:view)
  app.get(
    "/",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(
          ["admin", "hr", "c_level", "director", "superadmin"],
          ["audit:view"],
        ),
      ],
    },
    async (request, reply) => {
      const parsed = queryLogsSchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.status(400).send({
          message: "Invalid query parameters",
          issues: parsed.error.issues,
        });
      }

      const { date, sensitivity, source, module, limit } = parsed.data;
      const conditions = [];

      if (request.user.role !== "superadmin") {
        if (!request.user.orgId) {
          return reply
            .status(400)
            .send({ message: "Organization ID is required" });
        }
        conditions.push(eq(activityLogs.orgId, request.user.orgId));
      }

      if (sensitivity) {
        conditions.push(eq(activityLogs.sensitivity, sensitivity));
      }
      if (source) {
        conditions.push(eq(activityLogs.source, source));
      }
      if (module) {
        conditions.push(eq(activityLogs.module, module));
      }
      if (date) {
        const start = new Date(`${date}T00:00:00.000Z`);
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
        conditions.push(gte(activityLogs.createdAt, start));
        conditions.push(lt(activityLogs.createdAt, end));
      }

      const rows = await db
        .select()
        .from(activityLogs)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(activityLogs.createdAt))
        .limit(limit);

      return reply.send({
        count: rows.length,
        logs: rows,
      });
    },
  );
};
