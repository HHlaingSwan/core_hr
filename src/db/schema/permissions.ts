import {
  pgTable,
  uuid,
  text,
  boolean,
  integer,
  timestamp,
  index,
  primaryKey,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { organizations } from "./organizations.js";
import { users } from "./users.js";

export const permissions = pgTable(
  "permissions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    description: text("description"),
    module: text("module").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("idx_permissions_module").on(table.module)],
);

export const roles = pgTable(
  "roles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    description: text("description"),
    rankLevel: integer("rank_level").default(100).notNull(),
    isSystemDefault: boolean("is_system_default").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    // removed redundant idx_roles_org (covered by idx_roles_org_rank)
    index("idx_roles_org_rank").on(table.orgId, table.rankLevel),
  ],
);

export const rolePermissions = pgTable(
  "role_permissions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    roleId: uuid("role_id")
      .notNull()
      .references(() => roles.id, { onDelete: "cascade" }),
    permissionCode: text("permission_code").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_role_permissions_role").on(table.roleId),
    uniqueIndex("idx_role_permissions_role_code").on(
      table.roleId,
      table.permissionCode,
    ),
  ],
);

export const userRoles = pgTable(
  "user_roles",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    roleId: uuid("role_id")
      .notNull()
      .references(() => roles.id, { onDelete: "cascade" }),
    assignedAt: timestamp("assigned_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.roleId] }),
    index("idx_user_roles_role").on(table.roleId),
  ],
);

export const rolesRelations = relations(roles, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [roles.orgId],
    references: [organizations.id],
  }),
  rolePermissions: many(rolePermissions),
  userRoles: many(userRoles),
  users: many(users),
}));

export const userRolesRelations = relations(userRoles, ({ one }) => ({
  user: one(users, {
    fields: [userRoles.userId],
    references: [users.id],
  }),
  role: one(roles, {
    fields: [userRoles.roleId],
    references: [roles.id],
  }),
}));

export const rolePermissionsRelations = relations(
  rolePermissions,
  ({ one }) => ({
    role: one(roles, {
      fields: [rolePermissions.roleId],
      references: [roles.id],
    }),
  }),
);

export const permissionsRelations = relations(permissions, () => ({}));

export const moduleAccessRules = pgTable(
  "module_access_rules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id").references(() => organizations.id, {
      onDelete: "cascade",
    }),
    moduleKey: text("module_key").notNull(),
    mode: text("mode").notNull().default("gated"), // 'platform' | 'baseline' | 'gated' | 'disabled'
    requiredPermissions: text("required_permissions")
      .array()
      .notNull()
      .default([]),
    matchMode: text("match_mode").notNull().default("any"), // 'any' | 'all'
    fallbackRoles: text("fallback_roles").array().notNull().default([]),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_module_access_org_key").on(table.orgId, table.moduleKey),
  ],
);

export const moduleAccessRulesRelations = relations(
  moduleAccessRules,
  ({ one }) => ({
    organization: one(organizations, {
      fields: [moduleAccessRules.orgId],
      references: [organizations.id],
    }),
  }),
);
