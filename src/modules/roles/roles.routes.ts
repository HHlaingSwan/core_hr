import { FastifyInstance, FastifyPluginAsync } from "fastify";
import {
  eq,
  and,
  or,
  isNull,
  sql,
  asc,
} from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  roles,
  rolePermissions,
  permissions,
  moduleAccessRules,
  userRoles,
} from "../../db/schema/permissions.js";
import { users } from "../../db/schema/users.js";
import { authenticate, authorizeRoleOrPermission, invalidateUserPermissionsCache } from "../../middleware/auth.js";
import { cacheService } from "../../services/cache.service.js";

export const DEFAULT_PERMISSIONS = [
  // Employees module
  {
    code: "employees:view",
    name: "View Employees",
    description: "View employee profiles and organizational directory",
    module: "employees",
  },
  {
    code: "employees:manage",
    name: "Manage Employees",
    description: "Create and update employee profile details",
    module: "employees",
  },
  {
    code: "employees:suspend",
    name: "Suspend / Reactivate Employees",
    description: "Suspend active employee accounts and reactivate suspended accounts",
    module: "employees",
  },
  {
    code: "employees:delete",
    name: "Delete Employees",
    description: "Permanently remove employee accounts from the organization",
    module: "employees",
  },
  {
    code: "employees:reset_password",
    name: "Reset Employee Passwords",
    description: "Reset employee account passwords to temporary default and require change on next login",
    module: "employees",
  },
  {
    code: "employees:salary:view",
    name: "View Salary & Compensation",
    description:
      "Access sensitive base salary, allowances, and bank information",
    module: "employees",
  },

  // Attendance module
  {
    code: "attendance:view",
    name: "View Attendance",
    description: "View daily logs, shift assignments, and branch locations",
    module: "attendance",
  },
  {
    code: "attendance:punch",
    name: "Clock In/Out",
    description: "Record daily punches via geofenced mobile app or kiosk",
    module: "attendance",
  },
  {
    code: "attendance:manage",
    name: "Regularize Attendance",
    description: "Submit attendance regularization and correction requests",
    module: "attendance",
  },
  {
    code: "attendance:approve",
    name: "Approve Attendance",
    description: "Review and approve subordinate regularization requests",
    module: "attendance",
  },
  {
    code: "shifts:manage",
    name: "Manage Shifts & Coverage",
    description: "Configure department shifts and substitute coverage rules",
    module: "attendance",
  },

  // Leaves module
  {
    code: "leaves:view",
    name: "View Leaves",
    description: "View personal and team leave quotas and histories",
    module: "leaves",
  },
  {
    code: "leaves:apply",
    name: "Apply Leave",
    description: "Submit leave applications and upload doctor certificates",
    module: "leaves",
  },
  {
    code: "leaves:approve",
    name: "Approve Leaves",
    description: "Review, approve, or reject team leave applications",
    module: "leaves",
  },
  {
    code: "leaves:override",
    name: "HR Leave Override",
    description:
      "Execute company-wide leave verification and emergency overrides",
    module: "leaves",
  },
  {
    code: "leaves:records",
    name: "View Leave Records",
    description:
      "View organization-wide monthly employee leave records and remaining leave quotas",
    module: "leaves",
  },

  // Payroll module
  {
    code: "payroll:view",
    name: "View Payslips",
    description: "View personal payslips and tax deduction summaries",
    module: "payroll",
  },
  {
    code: "payroll:process",
    name: "Execute Pay Run",
    description: "Generate monthly pay runs, bonuses, and SSB compliance",
    module: "payroll",
  },

  // Expense Claims module
  {
    code: "claims:view",
    name: "View Claims",
    description: "View expense reimbursement submissions and receipts",
    module: "claims",
  },
  {
    code: "claims:submit",
    name: "Submit Claim",
    description: "File expense receipts for company reimbursement",
    module: "claims",
  },
  {
    code: "claims:approve",
    name: "Approve Claims",
    description: "Review and approve employee expense claims",
    module: "claims",
  },

  // Roles & Permissions module
  {
    code: "roles:view",
    name: "View Roles",
    description: "View company security roles and permission matrix",
    module: "roles",
  },
  {
    code: "roles:manage",
    name: "Manage Roles",
    description: "Create, edit, and delete custom security roles",
    module: "roles",
  },

  // Announcements module
  {
    code: "announcements:view",
    name: "View Announcements",
    description: "Read published directives and acknowledgment notices",
    module: "announcements",
  },
  {
    code: "announcements:manage",
    name: "Publish Announcements",
    description: "Compose and broadcast organizational directives",
    module: "announcements",
  },

  // Reports & Audit module
  {
    code: "reports:view",
    name: "View Reports & Analytics",
    description:
      "Access workforce analytics, leave utilization, and payroll summaries",
    module: "reports",
  },
  {
    code: "audit:view",
    name: "View Audit Logs",
    description:
      "Inspect immutable approval and operational compliance audit trails",
    module: "audit",
  },

  // Notifications module
  {
    code: "notifications:send",
    name: "Send Push Notifications",
    description:
      "Compose and broadcast push notifications to employees and coworkers",
    module: "notifications",
  },
];

export interface SystemRoleDefinition {
  name: string;
  code: string;
  rankLevel: number;
  description: string;
  permissions: string[];
}

export const DEFAULT_SYSTEM_ROLES: SystemRoleDefinition[] = [
  {
    name: "Organization Administrator",
    code: "org_admin",
    rankLevel: 1,
    description:
      "Full master administrative access across all organization modules and settings",
    permissions: DEFAULT_PERMISSIONS.map((p) => p.code),
  },
  {
    name: "Board of Directors / Managing Director",
    code: "director",
    rankLevel: 2,
    description:
      "Executive strategic governance, company-wide audit, and directives broadcasting",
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
      "reports:view",
      "audit:view",
    ],
  },
  {
    name: "Executive Suite (C-Level)",
    code: "c_level",
    rankLevel: 3,
    description:
      "Executive operational leadership, cross-department management, and high-level approvals",
    permissions: [
      "employees:view",
      "employees:manage",
      "employees:salary:view",
      "attendance:view",
      "attendance:approve",
      "shifts:manage",
      "leaves:view",
      "leaves:apply",
      "leaves:approve",
      "leaves:override",
      "payroll:view",
      "claims:view",
      "claims:submit",
      "claims:approve",
      "announcements:view",
      "announcements:manage",
      "reports:view",
      "audit:view",
    ],
  },
  {
    name: "IT & Operations Administrator",
    code: "admin",
    rankLevel: 4,
    description:
      "Technical platform management, shift scheduling, branch locations, and custom roles",
    permissions: [
      "employees:view",
      "employees:manage",
      "attendance:view",
      "attendance:manage",
      "attendance:approve",
      "shifts:manage",
      "leaves:view",
      "roles:view",
      "roles:manage",
      "announcements:view",
      "announcements:manage",
      "reports:view",
      "audit:view",
    ],
  },
  {
    name: "Human Resources Specialist",
    code: "hr",
    rankLevel: 5,
    description:
      "Employee lifecycle, attendance regularization, leave administration, and internal announcements",
    permissions: [
      "employees:view",
      "employees:manage",
      "employees:salary:view",
      "attendance:view",
      "attendance:manage",
      "attendance:approve",
      "shifts:manage",
      "leaves:view",
      "leaves:approve",
      "leaves:override",
      "leaves:records",
      "payroll:view",
      "payroll:process",
      "claims:view",
      "announcements:view",
      "announcements:manage",
      "reports:view",
      "audit:view",
    ],
  },
  {
    name: "Finance & Payroll Specialist",
    code: "finance",
    rankLevel: 6,
    description:
      "Monthly payroll generation, Myanmar SSB compliance, and expense reimbursement",
    permissions: [
      "employees:view",
      "employees:salary:view",
      "attendance:view",
      "leaves:view",
      "payroll:view",
      "payroll:process",
      "claims:view",
      "claims:approve",
      "reports:view",
    ],
  },
  {
    name: "Team Lead / Manager",
    code: "manager",
    rankLevel: 7,
    description:
      "Direct line supervision, team leave approvals, attendance verification, and claim review",
    permissions: [
      "employees:view",
      "attendance:punch",
      "attendance:view",
      "attendance:approve",
      "shifts:manage",
      "leaves:view",
      "leaves:apply",
      "leaves:approve",
      "payroll:view",
      "claims:view",
      "claims:submit",
      "claims:approve",
      "announcements:view",
      "reports:view",
      "audit:view",
    ],
  },
  {
    name: "Standard Employee",
    code: "employee",
    rankLevel: 8,
    description:
      "General staff member self-service: geofence punch, leave application, expense claims, payslip access",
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
    if (DEFAULT_PERMISSIONS.length > 0) {
      const inserted = await executor
        .insert(permissions)
        .values(
          DEFAULT_PERMISSIONS.map((p) => ({
            code: p.code,
            name: p.name,
            description: p.description,
            module: p.module,
          })),
        )
        .onConflictDoNothing()
        .returning({ code: permissions.code });

      if (
        Array.isArray(inserted) &&
        inserted.some((p: { code: string }) => p.code === "leaves:records")
      ) {
        await executor.execute(sql`
          INSERT INTO role_permissions (role_id, permission_code)
          SELECT id, 'leaves:records'
          FROM roles
          WHERE is_system_default = true
            AND name IN ('Organization Administrator', 'Human Resources Specialist')
          ON CONFLICT DO NOTHING
        `);
        await invalidateUserPermissionsCache();
      }
    }
  } catch {
    // Ignore if table does not exist or already seeded
  }
}

export async function seedOrgDefaultRoles(
  orgId: string,
  executor: any = db,
): Promise<Map<string, string>> {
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
          rankLevel: roleDef.rankLevel,
          isSystemDefault: true,
        })
        .returning();
      roleId = inserted.id;
    }

    createdRolesMap.set(roleDef.code, roleId);

    // Ensure permissions are linked in role_permissions
    if (roleDef.permissions.length > 0 && roleId) {
      await executor
        .insert(rolePermissions)
        .values(
          roleDef.permissions.map((permCode) => ({
            roleId,
            permissionCode: permCode,
          })),
        )
        .onConflictDoNothing();
    }
  }

  return createdRolesMap;
}

export interface ModuleAccessRuleDefinition {
  moduleKey: string;
  mode: "platform" | "baseline" | "gated" | "disabled";
  requiredPermissions: string[];
  matchMode: "any" | "all";
  fallbackRoles: string[];
}

export const DEFAULT_MODULE_ACCESS_RULES: ModuleAccessRuleDefinition[] = [
  {
    moduleKey: "platformOrgs",
    mode: "platform",
    requiredPermissions: [],
    matchMode: "any",
    fallbackRoles: ["superadmin"],
  },
  {
    moduleKey: "dashboard",
    mode: "baseline",
    requiredPermissions: [],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "payroll", "admin", "director", "c_level"],
  },
  {
    moduleKey: "myRequests",
    mode: "baseline",
    requiredPermissions: [],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "payroll", "admin", "director", "c_level"],
  },
  {
    moduleKey: "organization",
    mode: "baseline",
    requiredPermissions: [],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "payroll", "admin", "director", "c_level"],
  },
  {
    moduleKey: "policies",
    mode: "baseline",
    requiredPermissions: [],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "payroll", "admin", "director", "c_level"],
  },
  {
    moduleKey: "settings",
    mode: "gated",
    requiredPermissions: ["roles:manage", "shifts:manage", "employees:manage"],
    matchMode: "any",
    fallbackRoles: [],
  },
  {
    moduleKey: "users",
    mode: "gated",
    requiredPermissions: ["employees:view", "employees:manage"],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "payroll", "admin", "director", "c_level"],
  },
  {
    moduleKey: "onboarding",
    mode: "gated",
    requiredPermissions: ["employees:manage"],
    matchMode: "any",
    fallbackRoles: ["hr", "admin", "c_level"],
  },
  {
    moduleKey: "approvals",
    mode: "gated",
    requiredPermissions: [
      "leaves:approve",
      "attendance:approve",
      "claims:approve",
      "leaves:override",
    ],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "admin", "c_level"],
  },
  {
    moduleKey: "leaveRecords",
    mode: "gated",
    requiredPermissions: ["leaves:records"],
    matchMode: "any",
    fallbackRoles: [],
  },
  {
    moduleKey: "hrQueue",
    mode: "gated",
    requiredPermissions: ["leaves:override", "employees:manage"],
    matchMode: "any",
    fallbackRoles: ["hr", "admin"],
  },
  {
    moduleKey: "substitutes",
    mode: "gated",
    requiredPermissions: [
      "shifts:manage",
      "attendance:approve",
      "leaves:approve",
    ],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "admin", "c_level"],
  },
  {
    moduleKey: "claims",
    mode: "gated",
    requiredPermissions: ["claims:view", "claims:submit", "claims:approve"],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "payroll", "admin", "director", "c_level"],
  },
  {
    moduleKey: "payroll",
    mode: "gated",
    requiredPermissions: [
      "payroll:view",
      "payroll:process",
      "employees:salary:view",
    ],
    matchMode: "any",
    fallbackRoles: ["hr", "payroll", "admin", "director", "c_level"],
  },
  {
    moduleKey: "payrollQueue",
    mode: "gated",
    requiredPermissions: ["payroll:process"],
    matchMode: "any",
    fallbackRoles: ["payroll", "admin"],
  },
  {
    moduleKey: "reports",
    mode: "gated",
    requiredPermissions: [
      "reports:view",
      "leaves:approve",
      "claims:approve",
      "payroll:process",
    ],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "payroll", "admin", "director", "c_level"],
  },
  {
    moduleKey: "alerts",
    mode: "gated",
    requiredPermissions: [
      "announcements:view",
      "announcements:manage",
      "notifications:send",
    ],
    matchMode: "any",
    fallbackRoles: ["manager", "hr", "admin", "director", "c_level"],
  },
  {
    moduleKey: "audit",
    mode: "gated",
    requiredPermissions: ["audit:view", "leaves:approve", "leaves:override"],
    matchMode: "any",
    fallbackRoles: [
      "superadmin",
      "manager",
      "hr",
      "admin",
      "director",
      "c_level",
    ],
  },
  {
    moduleKey: "roles",
    mode: "gated",
    requiredPermissions: ["roles:view", "roles:manage"],
    matchMode: "any",
    fallbackRoles: ["admin"],
  },
];

const BUILT_IN_PERMISSION_CODES = new Set(
  DEFAULT_PERMISSIONS.map((p) => p.code),
);
const VALID_MODULE_KEYS = new Set(
  DEFAULT_MODULE_ACCESS_RULES.map((r) => r.moduleKey),
);

export const rolesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // Ensure default system permissions exist (once per process, not on every GET)
  let defaultPermissionsSeededPromise: Promise<void> | null = null;
  const ensureDefaultPermissions = async () => {
    if (!defaultPermissionsSeededPromise) {
      defaultPermissionsSeededPromise = seedDefaultPermissions(db).catch((err) => {
        defaultPermissionsSeededPromise = null;
        throw err;
      });
    }
    await defaultPermissionsSeededPromise;
  };
  void ensureDefaultPermissions().catch(() => {});

  const PERMISSIONS_CATALOG_CACHE_KEY = "omni:permissions:catalog";

  // 1. GET /api/permissions (returns all permissions grouped by module)
  const getPermissionsHandler = async (_request: any, reply: any) => {
    const payload = await cacheService.getOrSet(
      PERMISSIONS_CATALOG_CACHE_KEY,
      async () => {
        await ensureDefaultPermissions();

        const allPerms = await db
          .select()
          .from(permissions)
          .orderBy(permissions.module, permissions.code);

        const enriched = allPerms.map((p) => ({
          ...p,
          isSystem: BUILT_IN_PERMISSION_CODES.has(p.code),
        }));

        const grouped: Record<string, typeof enriched> = {};
        for (const p of enriched) {
          if (!grouped[p.module]) {
            grouped[p.module] = [];
          }
          grouped[p.module].push(p);
        }

        return {
          count: enriched.length,
          permissions: enriched,
          modules: grouped,
          grouped,
        };
      },
      300,
    );

    return reply.send(payload);
  };

  app.get(
    "/permissions",
    { preHandler: [authenticate] },
    getPermissionsHandler,
  );
  app.get(
    "/roles/permissions",
    { preHandler: [authenticate] },
    getPermissionsHandler,
  );

  // 1b. POST /api/permissions (create custom permission code)
  app.post<{
    Body: {
      code: string;
      name: string;
      module: string;
      description?: string;
    };
  }>(
    "/permissions",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(["admin"], ["roles:manage"]),
      ],
    },
    async (request, reply) => {
      const { code, name, module, description } = request.body || {};
      const normalizedCode = (code || "").trim().toLowerCase();
      const normalizedModule = (module || "").trim().toLowerCase();

      if (
        !normalizedCode ||
        !/^[a-z0-9_]+(:[a-z0-9_]+)+$/.test(normalizedCode)
      ) {
        return reply.status(400).send({
          message:
            "Permission code must follow 'module:action' format using lowercase letters, numbers, underscores, and colons (e.g. 'analytics:export').",
        });
      }
      if (!name || !name.trim()) {
        return reply
          .status(400)
          .send({ message: "Permission name is required" });
      }
      if (!normalizedModule) {
        return reply
          .status(400)
          .send({ message: "Module category is required" });
      }

      const [existing] = await db
        .select({ id: permissions.id })
        .from(permissions)
        .where(eq(permissions.code, normalizedCode))
        .limit(1);

      if (existing) {
        return reply
          .status(409)
          .send({
            message: `Permission code '${normalizedCode}' already exists.`,
          });
      }

      const [created] = await db
        .insert(permissions)
        .values({
          code: normalizedCode,
          name: name.trim(),
          module: normalizedModule,
          description: description?.trim() || null,
        })
        .returning();

      await cacheService.del(PERMISSIONS_CATALOG_CACHE_KEY);

      return reply.status(201).send({
        message: "Custom permission created successfully",
        permission: { ...created, isSystem: false },
      });
    },
  );

  // 1c. DELETE /api/permissions/:code (delete custom permission & clean up references)
  app.delete<{
    Params: { code: string };
  }>(
    "/permissions/:code",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(["admin"], ["roles:manage"]),
      ],
    },
    async (request, reply) => {
      const code = decodeURIComponent(request.params.code || "")
        .trim()
        .toLowerCase();

      if (BUILT_IN_PERMISSION_CODES.has(code)) {
        return reply
          .status(400)
          .send({ message: "Built-in system permissions cannot be deleted." });
      }

      const [existing] = await db
        .select()
        .from(permissions)
        .where(eq(permissions.code, code))
        .limit(1);

      if (!existing) {
        return reply
          .status(404)
          .send({ message: "Permission code not found." });
      }

      await db.transaction(async (tx) => {
        await tx
          .delete(rolePermissions)
          .where(eq(rolePermissions.permissionCode, code));
        await tx.execute(
          sql`UPDATE users SET permissions = array_remove(permissions, ${code}) WHERE ${code} = ANY(permissions)`,
        );
        try {
          await tx.execute(
            sql`UPDATE module_access_rules SET required_permissions = array_remove(required_permissions, ${code}) WHERE ${code} = ANY(required_permissions)`,
          );
        } catch {
          // Ignore if module_access_rules table has not been pushed yet
        }
        await tx.delete(permissions).where(eq(permissions.code, code));
      });

      await Promise.all([
        cacheService.invalidatePattern("omni:access-rules:*"),
        cacheService.del(PERMISSIONS_CATALOG_CACHE_KEY),
      ]);

      return reply.send({
        success: true,
        message: `Custom permission '${code}' deleted successfully.`,
        code,
      });
    },
  );

  // 1d. Dynamic Module Access Matrix Endpoints (/api/access-rules)
  const resolveEffectiveAccessRules = async (orgId?: string | null) => {
    const cacheKey = `omni:access-rules:${orgId || "global"}`;
    const cached = await cacheService.get<any[]>(cacheKey);
    if (cached && cached.length > 0) {
      return cached;
    }

    const ruleMap = new Map<
      string,
      ModuleAccessRuleDefinition & { isOverridden: boolean }
    >();
    for (const def of DEFAULT_MODULE_ACCESS_RULES) {
      ruleMap.set(def.moduleKey, { ...def, isOverridden: false });
    }

    try {
      const rows = await db
        .select()
        .from(moduleAccessRules)
        .where(
          orgId
            ? or(
                isNull(moduleAccessRules.orgId),
                eq(moduleAccessRules.orgId, orgId),
              )
            : isNull(moduleAccessRules.orgId),
        );

      // Apply global DB rows first, then org-specific overrides
      for (const row of rows.filter((r) => !r.orgId)) {
        ruleMap.set(row.moduleKey, {
          moduleKey: row.moduleKey,
          mode: (row.mode as any) || "gated",
          requiredPermissions: row.requiredPermissions || [],
          matchMode: (row.matchMode as any) || "any",
          fallbackRoles: row.fallbackRoles || [],
          isOverridden: false,
        });
      }
      if (orgId) {
        for (const row of rows.filter((r) => r.orgId === orgId)) {
          ruleMap.set(row.moduleKey, {
            moduleKey: row.moduleKey,
            mode: (row.mode as any) || "gated",
            requiredPermissions: row.requiredPermissions || [],
            matchMode: (row.matchMode as any) || "any",
            fallbackRoles: row.fallbackRoles || [],
            isOverridden: true,
          });
        }
      }
    } catch {
      // Graceful fallback to DEFAULT_MODULE_ACCESS_RULES if table hasn't been pushed yet
    }

    const result = Array.from(ruleMap.values());
    await cacheService.set(cacheKey, result, 300);
    return result;
  };

  app.get(
    "/access-rules",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const rules = await resolveEffectiveAccessRules(request.user.orgId);
      return reply.send({ count: rules.length, rules });
    },
  );

  app.put<{
    Params: { moduleKey: string };
    Body: {
      mode: "baseline" | "gated" | "disabled";
      requiredPermissions?: string[];
      matchMode?: "any" | "all";
    };
  }>(
    "/access-rules/:moduleKey",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(["admin"], ["roles:manage"]),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply
          .status(400)
          .send({ message: "Organization ID is required" });
      }

      const { moduleKey } = request.params;
      if (!VALID_MODULE_KEYS.has(moduleKey) || moduleKey === "platformOrgs") {
        return reply
          .status(400)
          .send({
            message: `Invalid or locked workspace module '${moduleKey}'.`,
          });
      }

      const {
        mode,
        requiredPermissions = [],
        matchMode = "any",
      } = request.body || {};
      if (!["baseline", "gated", "disabled"].includes(mode)) {
        return reply
          .status(400)
          .send({
            message: "Mode must be 'baseline', 'gated', or 'disabled'.",
          });
      }
      if (!["any", "all"].includes(matchMode)) {
        return reply
          .status(400)
          .send({ message: "matchMode must be 'any' or 'all'." });
      }

      const defaultRule = DEFAULT_MODULE_ACCESS_RULES.find(
        (r) => r.moduleKey === moduleKey,
      )!;
      const cleanedPerms = Array.from(
        new Set(requiredPermissions.map((p) => p.trim()).filter(Boolean)),
      );

      const [existing] = await db
        .select()
        .from(moduleAccessRules)
        .where(
          and(
            eq(moduleAccessRules.orgId, orgId),
            eq(moduleAccessRules.moduleKey, moduleKey),
          ),
        )
        .limit(1);

      if (existing) {
        await db
          .update(moduleAccessRules)
          .set({
            mode,
            requiredPermissions: cleanedPerms,
            matchMode,
            updatedAt: new Date(),
          })
          .where(eq(moduleAccessRules.id, existing.id));
      } else {
        await db.insert(moduleAccessRules).values({
          orgId,
          moduleKey,
          mode,
          requiredPermissions: cleanedPerms,
          matchMode,
          fallbackRoles: defaultRule.fallbackRoles,
        });
      }

      await cacheService.del(`omni:access-rules:${orgId}`);
      const updatedRules = await resolveEffectiveAccessRules(orgId);
      const rule = updatedRules.find((r) => r.moduleKey === moduleKey);

      return reply.send({
        message: `Access rule for '${moduleKey}' updated successfully.`,
        rule,
      });
    },
  );

  app.post(
    "/access-rules/reset",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(["admin"], ["roles:manage"]),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply
          .status(400)
          .send({ message: "Organization ID is required" });
      }

      await db
        .delete(moduleAccessRules)
        .where(eq(moduleAccessRules.orgId, orgId));
      await cacheService.del(`omni:access-rules:${orgId}`);
      const rules = await resolveEffectiveAccessRules(orgId);

      return reply.send({
        message: "Module Access Matrix reset to system defaults.",
        rules,
      });
    },
  );

  // 2. GET /api/roles (returns org roles with attached permissions and userCount)
  app.get(
    "/roles",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(
          ["admin", "hr", "director", "c_level"],
          ["roles:view"],
        ),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply
          .status(400)
          .send({ message: "Organization ID is required" });
      }

      // Fetch user counts, org roles, role permissions, and permission catalog in parallel
      const [userCounts, orgRoles, allRolePerms, allPermissionRows] = await Promise.all([
        db
          .select({
            roleId: userRoles.roleId,
            count: sql<number>`count(distinct ${userRoles.userId})::int`,
          })
          .from(userRoles)
          .innerJoin(users, eq(userRoles.userId, users.id))
          .where(eq(users.orgId, orgId))
          .groupBy(userRoles.roleId),
        db
          .select()
          .from(roles)
          .where(eq(roles.orgId, orgId))
          .orderBy(asc(roles.rankLevel), asc(roles.name)),
        db
          .select({
            roleId: rolePermissions.roleId,
            permissionCode: rolePermissions.permissionCode,
          })
          .from(rolePermissions)
          .innerJoin(roles, eq(rolePermissions.roleId, roles.id))
          .where(eq(roles.orgId, orgId)),
        db
          .select({ code: permissions.code })
          .from(permissions),
      ]);

      const countMap = new Map<string, number>();
      for (const uc of userCounts) {
        if (uc.roleId) {
          countMap.set(uc.roleId, uc.count);
        }
      }

      const catalogCodes =
        allPermissionRows.length > 0
          ? allPermissionRows.map((p) => p.code)
          : DEFAULT_PERMISSIONS.map((p) => p.code);

      const rolesWithDetails = orgRoles.map((r) => {
        const perms = allRolePerms
          .filter((rp) => rp.roleId === r.id)
          .map((rp) => rp.permissionCode);
        const permSet = new Set(perms);
        const permissionFlags = Object.fromEntries(
          catalogCodes.map(
            (code) => [code, permSet.has(code) ? 1 : 0] as const,
          ),
        ) as Record<string, 0 | 1>;

        return {
          id: r.id,
          orgId: r.orgId,
          name: r.name,
          description: r.description,
          rankLevel: r.rankLevel,
          isSystemDefault: r.isSystemDefault,
          permissions: perms,
          permissionFlags,
          userCount: countMap.get(r.id) || 0,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        };
      });

      return reply.send({
        count: rolesWithDetails.length,
        roles: rolesWithDetails,
      });
    },
  );

  // 3. POST /api/roles (atomic db.transaction inserting role, shifting ranks if needed, and rolePermissions)
  app.post<{
    Body: {
      name: string;
      description?: string;
      rankLevel?: number;
      permissions?: string[];
    };
  }>(
    "/roles",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(["admin"], ["roles:manage"]),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply
          .status(400)
          .send({ message: "Organization ID is required" });
      }

      const {
        name,
        description,
        rankLevel: reqRankLevel,
        permissions: reqPermissions = [],
      } = request.body || {};

      if (!name || !name.trim()) {
        return reply.status(400).send({ message: "Role name is required" });
      }

      if (
        reqRankLevel !== undefined &&
        (!Number.isInteger(reqRankLevel) ||
          reqRankLevel < 1 ||
          reqRankLevel > 999)
      ) {
        return reply
          .status(400)
          .send({ message: "Rank level must be an integer between 1 and 999" });
      }

      // Atomic Multi-Table Mutation via Drizzle Transaction
      const newRoleWithPerms = await db.transaction(async (tx) => {
        let targetRank = reqRankLevel;
        if (targetRank === undefined) {
          const [maxRow] = await tx
            .select({
              maxRank: sql<number>`coalesce(max(${roles.rankLevel}), 0)::int`,
            })
            .from(roles)
            .where(eq(roles.orgId, orgId));
          targetRank = (maxRow?.maxRank ?? 0) + 1;
        }

        const [newRole] = await tx
          .insert(roles)
          .values({
            orgId,
            name: name.trim(),
            description: description ? description.trim() : null,
            rankLevel: targetRank,
            isSystemDefault: false,
          })
          .returning();

        if (Array.isArray(reqPermissions) && reqPermissions.length > 0) {
          await tx.insert(rolePermissions).values(
            reqPermissions.map((code: string) => ({
              roleId: newRole.id,
              permissionCode: code,
            })),
          );
        }

        return {
          ...newRole,
          permissions: reqPermissions,
          userCount: 0,
        };
      });

      await cacheService.del(PERMISSIONS_CATALOG_CACHE_KEY);

      return reply.status(201).send({
        message: "Role created successfully",
        role: newRoleWithPerms,
      });
    },
  );

  // 4. PUT /api/roles/:id (atomic update with rank rebalancing)
  app.put<{
    Params: { id: string };
    Body: {
      name?: string;
      description?: string;
      rankLevel?: number;
      permissions?: string[];
    };
  }>(
    "/roles/:id",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(["admin"], ["roles:manage"]),
      ],
    },
    async (request, reply) => {
      const { id } = request.params;
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply
          .status(400)
          .send({ message: "Organization ID is required" });
      }

      const {
        name,
        description,
        rankLevel: reqRankLevel,
        permissions: reqPermissions,
      } = request.body || {};

      if (
        reqRankLevel !== undefined &&
        (!Number.isInteger(reqRankLevel) ||
          reqRankLevel < 1 ||
          reqRankLevel > 999)
      ) {
        return reply
          .status(400)
          .send({ message: "Rank level must be an integer between 1 and 999" });
      }

      // Object-Level Authorization: verify role belongs to organization
      const [existing] = await db
        .select()
        .from(roles)
        .where(and(eq(roles.id, id), eq(roles.orgId, orgId)))
        .limit(1);

      if (!existing) {
        return reply
          .status(404)
          .send({ message: "Role not found or access denied" });
      }

      const isRankOnlyUpdate =
        reqRankLevel !== undefined &&
        name === undefined &&
        description === undefined &&
        reqPermissions === undefined;

      if (existing.name === "Organization Administrator" && !isRankOnlyUpdate) {
        return reply
          .status(400)
          .send({ message: "System default roles cannot be modified" });
      }

      // Atomic update in transaction
      const updatedRole = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(roles)
          .set({
            name: name ? name.trim() : existing.name,
            description:
              typeof description === "string"
                ? description.trim()
                : existing.description,
            rankLevel: reqRankLevel ?? existing.rankLevel,
            updatedAt: new Date(),
          })
          .where(eq(roles.id, id))
          .returning();

        if (Array.isArray(reqPermissions)) {
          await tx
            .delete(rolePermissions)
            .where(eq(rolePermissions.roleId, id));
          if (reqPermissions.length > 0) {
            await tx.insert(rolePermissions).values(
              reqPermissions.map((code: string) => ({
                roleId: id,
                permissionCode: code,
              })),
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

      await invalidateUserPermissionsCache();
      return reply.send({
        message: "Role updated successfully",
        role: updatedRole,
      });
    },
  );

  // 5. DELETE /api/roles/:id (delete custom role, compact ranks; guard default roles)
  app.delete<{
    Params: { id: string };
  }>(
    "/roles/:id",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(["admin"], ["roles:manage"]),
      ],
    },
    async (request, reply) => {
      const { id } = request.params;
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply
          .status(400)
          .send({ message: "Organization ID is required" });
      }

      const [existing] = await db
        .select()
        .from(roles)
        .where(and(eq(roles.id, id), eq(roles.orgId, orgId)))
        .limit(1);

      if (!existing) {
        return reply
          .status(404)
          .send({ message: "Role not found or access denied" });
      }

      if (existing.name === "Organization Administrator") {
        return reply
          .status(400)
          .send({ message: "System default roles cannot be deleted" });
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

      await invalidateUserPermissionsCache();

      return reply.send({
        message: "Role deleted successfully",
        roleId: id,
      });
    },
  );
};
