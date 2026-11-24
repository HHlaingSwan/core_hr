import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, or, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index";
import { roles, rolePermissions, permissions } from "../../db/schema/permissions";
import { users } from "../../db/schema/users";
import { authenticate, authorize } from "../../middleware/auth";

export const DEFAULT_PERMISSIONS = [
  // Employees module
  { code: "employees:view", name: "View Employees", description: "View employee profiles and organizational directory", module: "employees" },
  { code: "employees:manage", name: "Manage Employees", description: "Create and update employee profile details", module: "employees" },
  { code: "employees:salary:view", name: "View Salary & Compensation", description: "Access sensitive base salary, allowances, and bank information", module: "employees" },
  
  // Attendance module
  { code: "attendance:view", name: "View Attendance", description: "View daily logs, shift assignments, and branch locations", module: "attendance" },
  { code: "attendance:punch", name: "Clock In/Out", description: "Record daily punches via geofenced mobile app or kiosk", module: "attendance" },
  { code: "attendance:manage", name: "Regularize Attendance", description: "Submit attendance regularization and correction requests", module: "attendance" },
  { code: "attendance:approve", name: "Approve Attendance", description: "Review and approve subordinate regularization requests", module: "attendance" },
  
  // Leaves module
  { code: "leaves:view", name: "View Leaves", description: "View personal and team leave quotas and histories", module: "leaves" },
  { code: "leaves:apply", name: "Apply Leave", description: "Submit leave applications and upload doctor certificates", module: "leaves" },
  { code: "leaves:approve", name: "Approve Leaves", description: "Review, approve, or reject team leave applications", module: "leaves" },
  
  // Payroll module
  { code: "payroll:view", name: "View Payslips", description: "View personal payslips and tax deduction summaries", module: "payroll" },
  { code: "payroll:process", name: "Execute Pay Run", description: "Generate monthly pay runs, bonuses, and SSB compliance", module: "payroll" },
  
  // Expense Claims module
  { code: "claims:view", name: "View Claims", description: "View expense reimbursement submissions and receipts", module: "claims" },
  { code: "claims:submit", name: "Submit Claim", description: "File expense receipts for company reimbursement", module: "claims" },
  { code: "claims:approve", name: "Approve Claims", description: "Review and approve employee expense claims", module: "claims" },
  
  // Roles & Permissions module
  { code: "roles:view", name: "View Roles", description: "View company security roles and permission matrix", module: "roles" },
  { code: "roles:manage", name: "Manage Roles", description: "Create, edit, and delete custom security roles", module: "roles" },
  
  // Announcements module
  { code: "announcements:view", name: "View Announcements", description: "Read published directives and acknowledgment notices", module: "announcements" },
  { code: "announcements:manage", name: "Publish Announcements", description: "Compose and broadcast organizational directives", module: "announcements" },

  // Notifications module
  { code: "notifications:send", name: "Send Push Notifications", description: "Compose and broadcast push notifications to employees and coworkers", module: "notifications" },
];

export interface SystemRoleDefinition {
  name: string;
  code: string;
  description: string;
  permissions: string[];
}

export const DEFAULT_SYSTEM_ROLES: SystemRoleDefinition[] = [
  {
    name: "Organization Administrator",
    code: "org_admin",
    description: "Full master administrative access across all organization modules and settings",
    permissions: DEFAULT_PERMISSIONS.map((p) => p.code),
  },
  {
    name: "Board of Directors / Managing Director",
    code: "director",
    description: "Executive strategic governance, company-wide audit, and directives broadcasting",
    permissions: [
      "employees:view",
      "employees:salary:view",
      "attendance:view",
      "leaves:view",
      "payroll:view",
      "claims:view",
      "roles:view",
      "announcements:view",
      "announcements:manage",
    ],
  },
  {
    name: "Executive Suite (C-Level)",
    code: "c_level",
    description: "Executive operational leadership, cross-department management, and high-level approvals",
    permissions: [
      "employees:view",
      "employees:salary:view",
      "attendance:view",
      "attendance:approve",
      "leaves:view",
      "leaves:apply",
      "leaves:approve",
      "payroll:view",
      "claims:view",
      "claims:submit",
      "claims:approve",
      "announcements:view",
      "announcements:manage",
    ],
  },
  {
    name: "IT & Operations Administrator",
    code: "admin",
    description: "Technical platform management, shift scheduling, branch locations, and custom roles",
    permissions: [
      "employees:view",
      "employees:manage",
      "attendance:view",
      "attendance:manage",
      "attendance:approve",
      "leaves:view",
      "roles:view",
      "roles:manage",
      "announcements:view",
      "announcements:manage",
    ],
  },
  {
    name: "Human Resources Specialist",
    code: "hr",
    description: "Employee lifecycle, attendance regularization, leave administration, and internal announcements",
    permissions: [
      "employees:view",
      "employees:manage",
      "employees:salary:view",
      "attendance:view",
      "attendance:manage",
      "attendance:approve",
      "leaves:view",
      "leaves:approve",
      "announcements:view",
      "announcements:manage",
    ],
  },
  {
    name: "Finance & Payroll Specialist",
    code: "finance",
    description: "Monthly payroll generation, Myanmar SSB compliance, and expense reimbursement",
    permissions: [
      "employees:view",
      "employees:salary:view",
      "payroll:view",
      "payroll:process",
      "claims:view",
      "claims:approve",
    ],
  },
  {
    name: "Team Lead / Manager",
    code: "manager",
    description: "Direct line supervision, team leave approvals, attendance verification, and claim review",
    permissions: [
      "employees:view",
      "attendance:punch",
      "attendance:view",
      "attendance:approve",
      "leaves:view",
      "leaves:apply",
      "leaves:approve",
      "payroll:view",
      "claims:view",
      "claims:submit",
      "claims:approve",
      "announcements:view",
    ],
  },
  {
    name: "Standard Employee",
    code: "employee",
    description: "General staff member self-service: geofence punch, leave application, expense claims, payslip access",
    permissions: [
      "attendance:punch",
      "attendance:view",
      "attendance:manage",
      "leaves:apply",
      "leaves:view",
      "payroll:view",
      "claims:submit",
      "claims:view",
      "announcements:view",
    ],
  },
];

export async function seedDefaultPermissions(executor: any = db) {
  try {
    for (const p of DEFAULT_PERMISSIONS) {
      await executor
        .insert(permissions)
        .values({
          code: p.code,
          name: p.name,
          description: p.description,
          module: p.module,
        })
        .onConflictDoNothing();
    }
  } catch {
    // Ignore if table does not exist or already seeded
  }
}

export async function seedOrgDefaultRoles(orgId: string, executor: any = db): Promise<Map<string, string>> {
  await seedDefaultPermissions(executor);

  const createdRolesMap = new Map<string, string>();

  for (const roleDef of DEFAULT_SYSTEM_ROLES) {
    const [existing] = await executor
      .select()
      .from(roles)
      .where(and(eq(roles.orgId, orgId), eq(roles.name, roleDef.name)))
      .limit(1);

    let roleId = existing?.id;

    if (!existing) {
      const [inserted] = await executor
        .insert(roles)
        .values({
          orgId,
          name: roleDef.name,
          description: roleDef.description,
          isSystemDefault: true,
        })
        .returning();
      roleId = inserted.id;
    }

    createdRolesMap.set(roleDef.code, roleId);

    // Ensure permissions are linked in role_permissions
    for (const permCode of roleDef.permissions) {
      const [existingPerm] = await executor
        .select()
        .from(rolePermissions)
        .where(
          and(
            eq(rolePermissions.roleId, roleId),
            eq(rolePermissions.permissionCode, permCode)
          )
        )
        .limit(1);

      if (!existingPerm) {
        await executor.insert(rolePermissions).values({
          roleId,
          permissionCode: permCode,
        });
      }
    }
  }

  return createdRolesMap;
}

export const rolesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // Ensure default system permissions exist
  const ensureDefaultPermissions = async () => {
    await seedDefaultPermissions(db);
  };

  // 1. GET /api/permissions (returns all permissions grouped by module)
  const getPermissionsHandler = async (_request: any, reply: any) => {
    await ensureDefaultPermissions();

    const allPerms = await db
      .select()
      .from(permissions)
      .orderBy(permissions.module, permissions.code);

    const grouped: Record<string, typeof allPerms> = {};
    for (const p of allPerms) {
      if (!grouped[p.module]) {
        grouped[p.module] = [];
      }
      grouped[p.module].push(p);
    }

    return reply.send({
      count: allPerms.length,
      permissions: allPerms,
      modules: grouped,
      grouped,
    });
  };

  app.get("/permissions", { preHandler: [authenticate] }, getPermissionsHandler);
  app.get("/roles/permissions", { preHandler: [authenticate] }, getPermissionsHandler);

  // 2. GET /api/roles (returns org roles with attached permissions and userCount)
  app.get("/roles", { preHandler: [authenticate] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    // SQL Aggregation First: count users grouped by role_id
    const userCounts = await db
      .select({
        roleId: users.roleId,
        count: sql<number>`count(${users.id})::int`,
      })
      .from(users)
      .where(eq(users.orgId, orgId))
      .groupBy(users.roleId);

    const countMap = new Map<string, number>();
    for (const uc of userCounts) {
      if (uc.roleId) {
        countMap.set(uc.roleId, uc.count);
      }
    }

    // Fetch organization roles and system default roles
    const orgRoles = await db
      .select()
      .from(roles)
      .where(or(eq(roles.orgId, orgId), eq(roles.isSystemDefault, true)))
      .orderBy(roles.isSystemDefault, roles.name);

    const roleIds = orgRoles.map((r) => r.id);
    const allRolePerms =
      roleIds.length > 0
        ? await db
            .select()
            .from(rolePermissions)
            .where(inArray(rolePermissions.roleId, roleIds))
        : [];

    const rolesWithDetails = orgRoles.map((r) => {
      const perms = allRolePerms
        .filter((rp) => rp.roleId === r.id)
        .map((rp) => rp.permissionCode);
      return {
        id: r.id,
        orgId: r.orgId,
        name: r.name,
        description: r.description,
        isSystemDefault: r.isSystemDefault,
        permissions: perms,
        userCount: countMap.get(r.id) || 0,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      };
    });

    return reply.send({
      count: rolesWithDetails.length,
      roles: rolesWithDetails,
    });
  });

  // 3. POST /api/roles (atomic db.transaction inserting role and rolePermissions)
  app.post<{
    Body: {
      name: string;
      description?: string;
      permissions?: string[];
    };
  }>("/roles", { preHandler: [authenticate, authorize(["admin"])] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    const { name, description, permissions: reqPermissions = [] } = request.body || {};

    if (!name || !name.trim()) {
      return reply.status(400).send({ message: "Role name is required" });
    }

    // Atomic Multi-Table Mutation via Drizzle Transaction
    const newRoleWithPerms = await db.transaction(async (tx) => {
      const [newRole] = await tx
        .insert(roles)
        .values({
          orgId,
          name: name.trim(),
          description: description ? description.trim() : null,
          isSystemDefault: false,
        })
        .returning();

      if (Array.isArray(reqPermissions) && reqPermissions.length > 0) {
        await tx.insert(rolePermissions).values(
          reqPermissions.map((code: string) => ({
            roleId: newRole.id,
            permissionCode: code,
          }))
        );
      }

      return {
        ...newRole,
        permissions: reqPermissions,
        userCount: 0,
      };
    });

    return reply.status(201).send({
      message: "Role created successfully",
      role: newRoleWithPerms,
    });
  });

  // 4. PUT /api/roles/:id (atomic update)
  app.put<{
    Params: { id: string };
    Body: {
      name?: string;
      description?: string;
      permissions?: string[];
    };
  }>("/roles/:id", { preHandler: [authenticate, authorize(["admin"])] }, async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    const { name, description, permissions: reqPermissions } = request.body || {};

    // Object-Level Authorization: verify role belongs to organization
    const [existing] = await db
      .select()
      .from(roles)
      .where(and(eq(roles.id, id), eq(roles.orgId, orgId)))
      .limit(1);

    if (!existing) {
      return reply.status(404).send({ message: "Role not found or access denied" });
    }

    if (existing.isSystemDefault) {
      return reply.status(400).send({ message: "System default roles cannot be modified" });
    }

    // Atomic update in transaction
    const updatedRole = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(roles)
        .set({
          name: name ? name.trim() : existing.name,
          description: typeof description === "string" ? description.trim() : existing.description,
          updatedAt: new Date(),
        })
        .where(eq(roles.id, id))
        .returning();

      if (Array.isArray(reqPermissions)) {
        await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, id));
        if (reqPermissions.length > 0) {
          await tx.insert(rolePermissions).values(
            reqPermissions.map((code: string) => ({
              roleId: id,
              permissionCode: code,
            }))
          );
        }
      }

      const assignedPerms = await tx
        .select({ code: rolePermissions.permissionCode })
        .from(rolePermissions)
        .where(eq(rolePermissions.roleId, id));

      return {
        ...updated,
        permissions: assignedPerms.map((p) => p.code),
      };
    });

    return reply.send({
      message: "Role updated successfully",
      role: updatedRole,
    });
  });

  // 5. DELETE /api/roles/:id (delete custom role; guard default roles)
  app.delete<{
    Params: { id: string };
  }>("/roles/:id", { preHandler: [authenticate, authorize(["admin"])] }, async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    const [existing] = await db
      .select()
      .from(roles)
      .where(and(eq(roles.id, id), eq(roles.orgId, orgId)))
      .limit(1);

    if (!existing) {
      return reply.status(404).send({ message: "Role not found or access denied" });
    }

    if (existing.isSystemDefault) {
      return reply.status(400).send({ message: "System default roles cannot be deleted" });
    }

    await db.transaction(async (tx) => {
      // Nullify roleId on any users assigned this role
      await tx
        .update(users)
        .set({ roleId: null })
        .where(eq(users.roleId, id));

      // Cascade will remove role_permissions, then delete role
      await tx.delete(roles).where(eq(roles.id, id));
    });

    return reply.send({
      message: "Role deleted successfully",
      roleId: id,
    });
  });
};
