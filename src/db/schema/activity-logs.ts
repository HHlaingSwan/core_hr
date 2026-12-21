import {
  pgTable,
  uuid,
  text,
  integer,
  jsonb,
  timestamp,
  index,
} from "drizzle-orm/pg-core";
import { organizations } from "./organizations.js";
import { users } from "./users.js";

export type ActivityLogSource = "ui_click" | "api_call";
export type ActivityLogSensitivity = "sensitive" | "standard";

export const activityLogs = pgTable(
  "activity_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    actorId: uuid("actor_id").references(() => users.id, {
      onDelete: "set null",
    }),
    actorEmail: text("actor_email"),
    actorRole: text("actor_role"),
    source: text("source").$type<ActivityLogSource>().notNull().default("api_call"),
    sensitivity: text("sensitivity")
      .$type<ActivityLogSensitivity>()
      .notNull()
      .default("standard"),
    module: text("module"),
    action: text("action").notNull(),
    resourceType: text("resource_type"),
    resourceId: text("resource_id"),
    buttonLabel: text("button_label"),
    pagePath: text("page_path"),
    httpMethod: text("http_method"),
    statusCode: integer("status_code"),
    durationMs: integer("duration_ms"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("idx_activity_logs_org_time").on(table.orgId, table.createdAt),
    index("idx_activity_logs_org_sensitivity_time").on(
      table.orgId,
      table.sensitivity,
      table.createdAt,
    ),
    index("idx_activity_logs_actor_time").on(table.actorId, table.createdAt),
    index("idx_activity_logs_source_time").on(table.source, table.createdAt),
  ],
);
