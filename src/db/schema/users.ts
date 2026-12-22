import {
  pgTable,
  uuid,
  text,
  boolean,
  numeric,
  integer,
  timestamp,
  date,
  jsonb,
  index,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import { organizations } from "./organizations.js";
import { roles, userRoles } from "./permissions.js";


export const departments = pgTable(
  "departments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    branchId: uuid("branch_id"),
    name: text("name").notNull(),
    code: text("code").notNull(),
    parentDepartmentId: uuid("parent_department_id"),
    leadId: uuid("lead_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_departments_org").on(table.orgId),
  ]
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    isOrgAdmin: boolean("is_org_admin").default(false).notNull(),
    branchId: uuid("branch_id"), // Base / Assigned Branch Location
    employeeCode: text("employee_code").notNull().unique(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    phone: text("phone"),
    avatarUrl: text("avatar_url"),
    role: text("role").notNull().default("employee"), // 'employee' | 'manager' | 'hr' | 'payroll' | 'admin'
    roleId: uuid("role_id").references(() => roles.id, {
      onDelete: "set null",
    }),
    departmentId: uuid("department_id").references(() => departments.id, {
      onDelete: "set null",
    }),
    departmentName: text("department_name"),
    designation: text("designation"),
    orgRank: integer("org_rank"),
    managerId: uuid("manager_id"),
    managerName: text("manager_name"),
    employmentType: text("employment_type").default("Full-time"),
    employmentStatus: text("employment_status").default("active").notNull(), // 'active' | 'resigned' | 'terminated'
    startDate: date("start_date"),
    probationEndDate: date("probation_end_date"),
    dateOfBirth: date("date_of_birth"),
    gender: text("gender"),
    maritalStatus: text("marital_status"),
    personalEmail: text("personal_email"),
    currentAddress: text("current_address"),
    emergencyContactName: text("emergency_contact_name"),
    emergencyContactRelationship: text("emergency_contact_relationship"),
    emergencyContactPhone: text("emergency_contact_phone"),
    nrcNumber: text("nrc_number"),
    ssbNumber: text("ssb_number"),
    taxNumber: text("tax_number"),
    bankName: text("bank_name"),
    bankAccountHolderName: text("bank_account_holder_name"),
    bankAccountNumber: text("bank_account_number"),
    baseSalary: numeric("base_salary", { precision: 12, scale: 2 }).default("0"),
    allowances: numeric("allowances", { precision: 12, scale: 2 }).default("0"),
    allowanceBreakdown: jsonb("allowance_breakdown").$type<{
      transport?: number;
      meal?: number;
      other?: number;
    }>(),
    hourlyRate: numeric("hourly_rate", { precision: 12, scale: 2 }).default("0"),
    active: boolean("active").default(true).notNull(),
    permissions: text("permissions").array(),
    mustChangePassword: boolean("must_change_password").default(false).notNull(),
    tempPassword: text("temp_password"),
    version: integer("version").default(1).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_users_org_role").on(table.orgId, table.role),
    index("idx_users_role_id").on(table.roleId),
    index("idx_users_manager").on(table.managerId),
    index("idx_users_branch").on(table.branchId),
    index("idx_users_org_dept").on(table.orgId, table.departmentId),
    index("idx_users_org_active").on(table.orgId, table.active),
    index("idx_users_name_trgm").using("gin", sql`${table.name} gin_trgm_ops`),
    index("idx_users_email_trgm").using("gin", sql`${table.email} gin_trgm_ops`),
    index("idx_users_code_trgm").using("gin", sql`${table.employeeCode} gin_trgm_ops`),
    index("idx_users_designation_trgm").using("gin", sql`${table.designation} gin_trgm_ops`),
    index("idx_users_dept_name_trgm").using("gin", sql`${table.departmentName} gin_trgm_ops`),
  ]
);

export const refreshTokens = pgTable(
  "refresh_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    isRevoked: boolean("is_revoked").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_refresh_tokens_user").on(table.userId),
    index("idx_refresh_tokens_active").on(table.userId, table.expiresAt).where(sql`${table.isRevoked} = false`),
  ]
);

export const departmentsRelations = relations(departments, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [departments.orgId],
    references: [organizations.id],
  }),
  users: many(users),
}));

export const usersRelations = relations(users, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [users.orgId],
    references: [organizations.id],
  }),
  department: one(departments, {
    fields: [users.departmentId],
    references: [departments.id],
  }),
  assignedRole: one(roles, {
    fields: [users.roleId],
    references: [roles.id],
  }),
  userRoles: many(userRoles),
  manager: one(users, {
    fields: [users.managerId],
    references: [users.id],
    relationName: "manager_subordinates",
  }),
  subordinates: many(users, {
    relationName: "manager_subordinates",
  }),
  refreshTokens: many(refreshTokens),
}));
