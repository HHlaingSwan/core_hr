import {
  pgTable,
  uuid,
  text,
  boolean,
  timestamp,
  jsonb,
  index,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import { users } from "./users.js";
import { organizations } from "./organizations.js";

export const userDevices = pgTable(
  "user_devices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(), // ExponentPushToken[...] or native device token
    platform: text("platform").default("android").notNull(), // 'ios' | 'android' | 'web'
    deviceName: text("device_name"),
    isActive: boolean("is_active").default(true).notNull(),
    lastUsedAt: timestamp("last_used_at").defaultNow().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_user_devices_user_active").on(table.userId, table.isActive),
    index("idx_user_devices_user_active_partial")
      .on(table.userId)
      .where(sql`${table.isActive} = true`),
    index("idx_user_devices_org").on(table.orgId),
  ],
);

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    category: text("category").notNull(), // 'approvals' | 'payroll' | 'announcements' | 'attendance' | 'claims' | 'general'
    title: text("title").notNull(),
    body: text("body").notNull(),
    data: jsonb("data").$type<{
      actionRoute?: string;
      targetId?: string;
      type?: string;
      [key: string]: any;
    }>(),
    isRead: boolean("is_read").default(false).notNull(),
    readAt: timestamp("read_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_notifications_user_read").on(table.userId, table.isRead),
    index("idx_notifications_user_unread")
      .on(table.userId, table.createdAt)
      .where(sql`${table.isRead} = false`),
    index("idx_notifications_user_created").on(table.userId, table.createdAt),
    index("idx_notifications_org_cat").on(table.orgId, table.category),
  ],
);

export const userDevicesRelations = relations(userDevices, ({ one }) => ({
  user: one(users, {
    fields: [userDevices.userId],
    references: [users.id],
  }),
  organization: one(organizations, {
    fields: [userDevices.orgId],
    references: [organizations.id],
  }),
}));

export const notificationsRelations = relations(notifications, ({ one }) => ({
  user: one(users, {
    fields: [notifications.userId],
    references: [users.id],
  }),
  organization: one(organizations, {
    fields: [notifications.orgId],
    references: [organizations.id],
  }),
}));
