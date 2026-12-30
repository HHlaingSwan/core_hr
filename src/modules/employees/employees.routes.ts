import { FastifyInstance, FastifyPluginAsync } from "fastify";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { eq, and, ilike, or, sql, inArray, lte, gte } from "drizzle-orm";
import { db } from "../../db/index.js";
import { users, departments, refreshTokens } from "../../db/schema/users.js";
import { roles, rolePermissions, userRoles } from "../../db/schema/permissions.js";
import { officeLocations, shifts, shiftAssignments, attendanceRecords } from "../../db/schema/attendance.js";
import { leaveBalances, leavePolicies, leaveRequests, leaveAuditLogs } from "../../db/schema/leaves.js";
import { overtimeRecords } from "../../db/schema/claims.js";
import { performanceReviews } from "../../db/schema/lifecycle.js";
import { payRuns } from "../../db/schema/payroll.js";
import { cacheService } from "../../services/cache.service.js";
import { validateAvatarUrl } from "../../utils/avatar.js";
import {
  authenticate,
  authorizePermission,
  authorizeRoleOrPermission,
  getUserEffectivePermissions,
  hasAnyEffectivePermission,
  hasRoleOrPermission,
  invalidateUserPermissionsCache,
} from "../../middleware/auth.js";

function defaultDesignationForRole(role?: string): string {
  switch ((role || "employee").toLowerCase()) {
    case "superadmin":
      return "Super Admin";
    case "org_admin":
    case "admin":
      return "Admin";
    case "hr":
      return "HR";
    case "manager":
      return "Manager";
    case "payroll":
    case "finance":
      return "Payroll";
    case "director":
      return "Director";
    case "c_level":
      return "Executive";
    case "employee":
    default:
      return "Staff";
  }
}

export interface AllowanceBreakdown {
  transport?: number;
  meal?: number;
  other?: number;
}

function computeAllowancesTotal(
  breakdown?: AllowanceBreakdown | null,
  fallback?: string
): string {
  if (breakdown && typeof breakdown === "object") {
    const total =
      (Number(breakdown.transport) || 0) +
      (Number(breakdown.meal) || 0) +
      (Number(breakdown.other) || 0);
    return total.toFixed(2);
  }
  return fallback ?? "0.00";
}

/** Maps an organization role display name to the legacy base role string. */
function resolveBaseRoleCode(roleName?: string | null, fallback = "employee"): string {
  if (!roleName) return fallback;
  const n = roleName.toLowerCase();
  if (n.includes("director") || n.includes("managing")) return "director";
  if (n.includes("c-level") || n.includes("executive")) return "c_level";
  if (n.includes("admin")) return "admin";
  if (n.includes("hr") || n.includes("human resource")) return "hr";
  if (n.includes("payroll") || n.includes("finance")) return "payroll";
  if (n.includes("manager") || n.includes("lead")) return "manager";
  if (n === "staff" || n.includes("employee") || n.includes("standard")) return "employee";
  return fallback;
}

/** Validates and deduplicates role IDs scoped to the caller's organization. */
async function resolveOrgRoleIds(
  orgId: string,
  roleIds?: string[],
  roleId?: string | null
): Promise<{ validIds: string[]; invalidCount: number; primaryRoleName: string | null }> {
  const raw = Array.isArray(roleIds) ? roleIds : roleId ? [roleId] : [];
  const uniqueIds = Array.from(new Set(raw.filter(Boolean)));
  if (uniqueIds.length === 0) return { validIds: [], invalidCount: 0, primaryRoleName: null };

  const found = await db
    .select({ id: roles.id, name: roles.name, rankLevel: roles.rankLevel })
    .from(roles)
    .where(and(eq(roles.orgId, orgId), inArray(roles.id, uniqueIds)));
  const validIds = found.map((r) => r.id);
  const sorted = [...found].sort((a, b) => a.rankLevel - b.rankLevel);
  return {
    validIds,
    invalidCount: uniqueIds.length - validIds.length,
    primaryRoleName: sorted[0]?.name ?? null,
  };
}

/** Fetches merged permission codes for a set of role IDs. */
async function getPermissionsForRoleIds(roleIds: string[]): Promise<string[]> {
  if (roleIds.length === 0) return [];
  const rows = await db
    .select({ permissionCode: rolePermissions.permissionCode })
    .from(rolePermissions)
    .where(inArray(rolePermissions.roleId, roleIds));
  return Array.from(new Set(rows.map((r) => r.permissionCode)));
}

function generateTempPassword(): string {
  const random = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `WorkHub@${random}!`;
}

function buildDefaultLeaveBalances(
  orgId: string,
  userId: string,
  year: number,
  policies?: Array<{ leaveType: string; annualEntitlement: string }>
) {
  const defaults = [
    { leaveType: "Annual", allocatedDays: "10.00" },
    { leaveType: "Sick", allocatedDays: "30.00" },
    { leaveType: "Casual", allocatedDays: "6.00" },
    { leaveType: "Unpaid", allocatedDays: "30.00" },
  ];
  const source =
    policies && policies.length > 0
      ? policies.map((p) => ({ leaveType: p.leaveType, allocatedDays: p.annualEntitlement }))
      : defaults;

  return source.map((item) => ({
    orgId,
    userId,
    leaveType: item.leaveType.toLowerCase() === "earned" ? "Annual"
      : item.leaveType.toLowerCase() === "medical" ? "Sick" : item.leaveType,
    year,
    allocatedDays: item.allocatedDays,
    usedDays: "0.00",
    pendingDays: "0.00",
    carriedOverDays: "0.00",
  }));
}

export const employeesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  /**
   * Validates that a manager assignment is org-scoped, active, non-self-referential,
   * and does not introduce a reporting cycle.
   */
  async function validateManagerAssignment(
    orgId: string,
    employeeId: string | null,
    managerId: string
  ): Promise<{ ok: true; managerName: string } | { ok: false; status: number; message: string }> {
    if (employeeId && managerId === employeeId) {
      return { ok: false, status: 400, message: "An employee cannot report to themselves." };
    }

    const orgUsers = await db
      .select({
        id: users.id,
        name: users.name,
        managerId: users.managerId,
        active: users.active,
      })
      .from(users)
      .where(eq(users.orgId, orgId));

    const byId = new Map(orgUsers.map((u) => [u.id, u]));
    const mgr = byId.get(managerId);
    if (!mgr) {
      return { ok: false, status: 400, message: "Selected manager does not belong to your organization." };
    }
    if (!mgr.active) {
      return { ok: false, status: 400, message: "Selected manager is inactive." };
    }

    if (employeeId) {
      const visited = new Set<string>([employeeId]);
      let currId: string | null = mgr.id;
      while (currId) {
        if (visited.has(currId)) {
          return {
            ok: false,
            status: 400,
            message: "Cannot assign manager: this would create a circular reporting loop.",
          };
        }
        visited.add(currId);
        currId = byId.get(currId)?.managerId ?? null;
      }
    }

    return { ok: true, managerName: mgr.name };
  }
  const manageLeaveBalances = authorizeRoleOrPermission(
    ["admin", "hr", "c_level"],
    ["employees:manage"]
  );

  function isGenderAllowedLeaveType(leaveType: string, gender?: string | null): boolean {
    const g = (gender || "").trim().toLowerCase();
    const lt = leaveType.trim().toLowerCase();
    if (g === "male" && lt === "maternity") return false;
    if (g === "female" && lt === "paternity") return false;
    return true;
  }

  app.get<{ Params: { id: string } }>(
    "/:id/leave-balances",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) return reply.status(403).send({ message: "Organization is required" });

      const isSelf = request.user.userId === request.params.id;
      if (!isSelf) {
        const permitted = await hasRoleOrPermission(
          request.user.userId,
          ["admin", "hr", "c_level"],
          ["employees:manage", "leaves:records", "leaves:override"],
          { isJwtOrgAdmin: request.user.isOrgAdmin, request }
        );
        if (!permitted) {
          return reply.status(403).send({
            statusCode: 403,
            error: "Forbidden",
            message: "You do not have permission to view this employee's leave balances.",
          });
        }
      }

      const [employee] = await db
        .select({ id: users.id, gender: users.gender })
        .from(users)
        .where(and(eq(users.id, request.params.id), eq(users.orgId, orgId)))
        .limit(1);
      if (!employee) return reply.status(404).send({ message: "Employee not found" });

      const balances = await db.select().from(leaveBalances).where(
        and(eq(leaveBalances.userId, employee.id), eq(leaveBalances.year, new Date().getFullYear()))
      );
      return reply.send(
        balances
          .filter((b) => isGenderAllowedLeaveType(b.leaveType, employee.gender))
          .map((balance) => {
            const allocated = Number(balance.allocatedDays) || 0;
            const used = Number(balance.usedDays) || 0;
            const pending = Number(balance.pendingDays) || 0;
            const carriedOver = Number(balance.carriedOverDays) || 0;
            const available = Math.max(
              0,
              Number((allocated + carriedOver - used - pending).toFixed(2))
            );
            return {
              leaveType: balance.leaveType,
              allocatedDays: allocated,
              usedDays: used,
              pendingDays: pending,
              carriedOverDays: carriedOver,
              availableDays: available,
            };
          })
      );
    }
  );

  app.put<{
    Params: { id: string };
    Body: { entitlements: Record<string, number> };
  }>(
    "/:id/leave-balances",
    { preHandler: [authenticate, manageLeaveBalances] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) return reply.status(403).send({ message: "Organization is required" });
      const [employee] = await db.select({ id: users.id }).from(users)
        .where(and(eq(users.id, request.params.id), eq(users.orgId, orgId))).limit(1);
      if (!employee) return reply.status(404).send({ message: "Employee not found" });

      const allowed = ["Casual", "Sick", "Annual", "Maternity", "Paternity", "Unpaid", "Compassionate", "Study"];
      const entries = Object.entries(request.body?.entitlements ?? {});
      if (entries.length === 0 || entries.some(([type, days]) =>
        !allowed.includes(type) || typeof days !== "number" || !Number.isFinite(days) || days < 0 || days > 365
      )) {
        return reply.status(400).send({ message: "Provide valid leave entitlements (0–365 days)" });
      }

      const year = new Date().getFullYear();
      try {
        await db.transaction(async (tx) => {
          const existingBalances = await tx
            .select({ id: leaveBalances.id, leaveType: leaveBalances.leaveType })
            .from(leaveBalances)
            .where(and(eq(leaveBalances.userId, employee.id), eq(leaveBalances.year, year)));
          const balanceByLowerType = new Map(
            existingBalances.map((b) => [b.leaveType.toLowerCase(), b.id]),
          );

          for (const [type, days] of entries) {
            const aliases = type === "Annual" ? ["annual", "earned"] : type === "Sick" ? ["sick", "medical"] : [type.toLowerCase()];
            const balanceId = aliases.map((a) => balanceByLowerType.get(a)).find(Boolean);
            if (balanceId) {
              const [updated] = await tx.update(leaveBalances)
                .set({ allocatedDays: days.toFixed(2), version: sql`${leaveBalances.version} + 1`, updatedAt: new Date() })
                .where(and(eq(leaveBalances.id, balanceId),
                  sql`${leaveBalances.usedDays} + ${leaveBalances.pendingDays} <= ${days} + ${leaveBalances.carriedOverDays}`))
                .returning({ id: leaveBalances.id });
              if (!updated) throw new Error("ENTITLEMENT_BELOW_RESERVED");
            } else {
              await tx.insert(leaveBalances).values({
                orgId, userId: employee.id, year, leaveType: type, allocatedDays: days.toFixed(2),
              });
            }
          }
        });
      } catch (error) {
        if (error instanceof Error && error.message === "ENTITLEMENT_BELOW_RESERVED") {
          return reply.status(409).send({ message: "Entitlement cannot be less than days already used or pending" });
        }
        throw error;
      }
      await cacheService.del(`omni:leaves:balances:${employee.id}`);
      return reply.send({ message: "Leave entitlements updated" });
    }
  );

  // 1. Get Employees Directory (Scoped to user's Organization with Backward-Compatible Pagination)
  app.get<{
    Querystring: {
      departmentId?: string;
      branchId?: string;
      scope?: string;
      view?: string;
      search?: string;
      role?: string;
      limit?: number;
      offset?: number;
    };
  }>("/", { preHandler: [authenticate] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "User is not associated with an organization" });
    }

    const { departmentId, branchId, scope, view, search, role } = request.query;

    // Lightweight Redis-cached active hierarchy mode (shared by Org Chart & Manager/Staff lookup dropdowns)
    if (view === "tree") {
      const payload = await cacheService.getOrSet(
        `org_chart:${orgId}`,
        async () => {
          const [members, userRoleRows, orgRoles, rolePermRows] = await Promise.all([
            db
              .select({
                id: users.id,
                employeeCode: users.employeeCode,
                name: users.name,
                email: users.email,
                avatarUrl: users.avatarUrl,
                role: users.role,
                roleId: users.roleId,
                isOrgAdmin: users.isOrgAdmin,
                branchId: users.branchId,
                departmentId: users.departmentId,
                departmentName: users.departmentName,
                designation: users.designation,
                orgRank: users.orgRank,
                managerId: users.managerId,
                managerName: users.managerName,
                active: users.active,
              })
              .from(users)
              .where(and(eq(users.orgId, orgId), eq(users.active, true), eq(users.isOrgAdmin, false)))
              .orderBy(users.employeeCode),
            db
              .select({
                userId: userRoles.userId,
                roleId: roles.id,
              })
              .from(userRoles)
              .innerJoin(roles, eq(userRoles.roleId, roles.id))
              .where(eq(roles.orgId, orgId)),
            db
              .select({ id: roles.id, name: roles.name, rankLevel: roles.rankLevel })
              .from(roles)
              .where(eq(roles.orgId, orgId)),
            db
              .select({
                roleId: rolePermissions.roleId,
                permissionCode: rolePermissions.permissionCode,
              })
              .from(rolePermissions)
              .innerJoin(roles, eq(rolePermissions.roleId, roles.id))
              .where(eq(roles.orgId, orgId)),
          ]);

          const permsByRoleId = new Map<string, string[]>();
          for (const row of rolePermRows) {
            const list = permsByRoleId.get(row.roleId) ?? [];
            list.push(row.permissionCode);
            permsByRoleId.set(row.roleId, list);
          }

          const roleById = new Map(orgRoles.map((r) => [r.id, r]));
          const userRoleIdsMap = new Map<string, string[]>();
          for (const row of userRoleRows) {
            const list = userRoleIdsMap.get(row.userId) ?? [];
            list.push(row.roleId);
            userRoleIdsMap.set(row.userId, list);
          }

          const visibleMembers = members.filter(
            (m) => !m.isOrgAdmin && m.role.toLowerCase() !== "org_admin"
          );

          const visibleIds = new Set(visibleMembers.map((m) => m.id));
          const rawManagerMap = new Map<string, string | null>(
            visibleMembers.map((m) => [
              m.id,
              m.managerId && m.managerId !== m.id && visibleIds.has(m.managerId)
                ? m.managerId
                : null,
            ])
          );

          const safeManagerMap = new Map<string, string | null>();
          for (const m of visibleMembers) {
            let curr: string | null = rawManagerMap.get(m.id) ?? null;
            const visited = new Set<string>([m.id]);
            let hasCycle = false;
            while (curr) {
              if (visited.has(curr)) {
                hasCycle = true;
                break;
              }
              visited.add(curr);
              curr = rawManagerMap.get(curr) ?? null;
            }
            safeManagerMap.set(m.id, hasCycle ? null : (rawManagerMap.get(m.id) ?? null));
          }

          const enrichedMembers = visibleMembers.map((m) => {
            const assignedIds = userRoleIdsMap.get(m.id) ?? [];
            const memberRoleIds =
              assignedIds.length > 0 ? assignedIds : m.roleId ? [m.roleId] : [];
            const resolvedRoles = memberRoleIds
              .map((id) => roleById.get(id))
              .filter((r): r is { id: string; name: string; rankLevel: number } => Boolean(r))
              .sort((a, b) => a.rankLevel - b.rankLevel);

            const primaryRole = resolvedRoles[0] ?? null;
            const roleRank = primaryRole ? primaryRole.rankLevel : null;
            const roleName = primaryRole ? primaryRole.name : null;
            const effectiveRank = m.orgRank ?? roleRank;
            const permissions = Array.from(
              new Set(memberRoleIds.flatMap((id) => permsByRoleId.get(id) ?? []))
            );
            const safeMgrId = safeManagerMap.get(m.id) ?? null;

            return {
              ...m,
              managerId: safeMgrId,
              managerName: safeMgrId ? m.managerName : null,
              orgRank: m.orgRank ?? null,
              roleName,
              rankLevel: effectiveRank,
              permissions,
            };
          });

          return {
            count: enrichedMembers.length,
            employees: enrichedMembers,
          };
        },
        120,
      );

      return reply.send(payload);
    }
    const isDirectoryScope = scope === "directory";
    const isSummaryView = !isDirectoryScope && view === "summary";
    const limit = Math.min(Math.max(1, Number(request.query.limit) || 10), 50);
    const offset = Math.max(0, Number(request.query.offset) || 0);

    const conditions = [eq(users.orgId, orgId), eq(users.isOrgAdmin, false)];

    let callerEffective: Awaited<ReturnType<typeof getUserEffectivePermissions>> | null = null;
    if (isDirectoryScope) {
      conditions.push(eq(users.active, true));
    } else {
      // If caller lacks org-wide employee permissions, scope to direct reports
      callerEffective = await getUserEffectivePermissions(request.user.userId, request);
      const hasOrgScope = hasAnyEffectivePermission(callerEffective, [
        "employees:view_all",
        "employees:manage",
      ]);
      if (!hasOrgScope) {
        conditions.push(eq(users.managerId, request.user.userId));
      }
    }

    if (departmentId) {
      conditions.push(eq(users.departmentId, departmentId));
    }
    if (branchId) {
      conditions.push(eq(users.branchId, branchId));
    }
    if (role) {
      conditions.push(eq(users.role, role.toLowerCase()));
    }
    if (search) {
      conditions.push(ilike(users.name, `%${search}%`));
    }

    // Run count aggregation and page query in parallel
    const [[countResult], employeeList] = await Promise.all([
      db
        .select({ total: sql<number>`count(*)::int` })
        .from(users)
        .where(and(...conditions)),
      db
        .select({
          id: users.id,
          employeeCode: users.employeeCode,
          name: users.name,
          email: users.email,
          phone: users.phone,
          avatarUrl: users.avatarUrl,
          role: users.role,
          roleId: users.roleId,
          isOrgAdmin: users.isOrgAdmin,
          permissions: users.permissions,
          departmentId: users.departmentId,
          departmentName: users.departmentName,
          branchId: users.branchId,
          branchName: officeLocations.name,
          designation: users.designation,
          orgRank: users.orgRank,
          managerId: users.managerId,
          managerName: users.managerName,
          employmentType: users.employmentType,
          employmentStatus: users.employmentStatus,
          startDate: users.startDate,
          probationEndDate: users.probationEndDate,
          dateOfBirth: users.dateOfBirth,
          gender: users.gender,
          maritalStatus: users.maritalStatus,
          personalEmail: users.personalEmail,
          currentAddress: users.currentAddress,
          emergencyContactName: users.emergencyContactName,
          emergencyContactRelationship: users.emergencyContactRelationship,
          emergencyContactPhone: users.emergencyContactPhone,
          nrcNumber: users.nrcNumber,
          ssbNumber: users.ssbNumber,
          bankName: users.bankName,
          bankAccountHolderName: users.bankAccountHolderName,
          bankAccountNumber: users.bankAccountNumber,
          baseSalary: users.baseSalary,
          allowances: users.allowances,
          allowanceBreakdown: users.allowanceBreakdown,
          active: users.active,
          version: users.version,
          createdAt: users.createdAt,
        })
        .from(users)
        .leftJoin(officeLocations, eq(users.branchId, officeLocations.id))
        .where(and(...conditions))
        .orderBy(users.employeeCode)
        .limit(limit)
        .offset(offset),
    ]);
    const totalCount = countResult?.total || 0;

    // Directory visibility does not grant access to individual attendance or leave.
    // Restrict the batch to the current page and to employees this caller may inspect.
    const effective = isDirectoryScope
      ? await getUserEffectivePermissions(request.user.userId, request)
      : callerEffective;
    const callerRole = effective?.role?.toLowerCase();
    const canViewPresence = effective &&
      effective.permissions.includes("attendance:view") &&
      effective.permissions.includes("leaves:view");
    const canViewOrgPresence = Boolean(canViewPresence && (
      effective.isOrgAdmin ||
      (effective.permissions.includes("employees:view") &&
        ["admin", "hr", "director", "c_level", "finance", "payroll"].includes(callerRole || "")) ||
      (effective.permissions.includes("employees:view") &&
        effective.permissions.includes("attendance:approve") &&
        effective.permissions.includes("leaves:approve"))
    ));
    const visiblePresenceIds = isDirectoryScope && canViewPresence
      ? employeeList
          .filter((emp) => canViewOrgPresence ||
            (callerRole === "manager" && emp.managerId === request.user.userId))
          .map((emp) => emp.id)
      : [];
    const today = new Date().toISOString().slice(0, 10);
    const empIds = employeeList.map((e) => e.id);
    const legacyRoleIds = employeeList.map((e) => e.roleId).filter((id): id is string => Boolean(id));

    const [dayRecords, dayLeaves, assignedRoleRows, legacyRankRows] = await Promise.all([
      visiblePresenceIds.length
        ? db.select({
            userId: attendanceRecords.userId,
            status: attendanceRecords.status,
            approvalStatus: attendanceRecords.approvalStatus,
            clockInTime: attendanceRecords.clockInTime,
            clockOutTime: attendanceRecords.clockOutTime,
          }).from(attendanceRecords).where(and(
            eq(attendanceRecords.orgId, orgId),
            eq(attendanceRecords.date, today),
            inArray(attendanceRecords.userId, visiblePresenceIds),
          ))
        : Promise.resolve([]),
      visiblePresenceIds.length
        ? db.select({
            userId: leaveRequests.userId,
            leaveType: leaveRequests.leaveType,
            endDate: leaveRequests.endDate,
          }).from(leaveRequests).where(and(
            eq(leaveRequests.orgId, orgId),
            eq(leaveRequests.status, "approved"),
            lte(leaveRequests.startDate, today),
            gte(leaveRequests.endDate, today),
            inArray(leaveRequests.userId, visiblePresenceIds),
          ))
        : Promise.resolve([]),
      empIds.length > 0
        ? db
            .select({
              userId: userRoles.userId,
              roleId: roles.id,
              roleName: roles.name,
              rankLevel: roles.rankLevel,
            })
            .from(userRoles)
            .innerJoin(roles, eq(userRoles.roleId, roles.id))
            .where(inArray(userRoles.userId, empIds))
        : Promise.resolve([]),
      legacyRoleIds.length > 0
        ? db
            .select({ id: roles.id, rankLevel: roles.rankLevel })
            .from(roles)
            .where(inArray(roles.id, legacyRoleIds))
        : Promise.resolve([]),
    ]);
    const attendanceByUser = new Map(dayRecords.map((record) => [record.userId, record]));
    const leaveByUser = new Map(dayLeaves.map((leave) => [leave.userId, leave]));
    const visiblePresenceIdSet = new Set(visiblePresenceIds);

    const allAssignedRoleIds = Array.from(new Set(assignedRoleRows.map((r) => r.roleId)));
    const combinedRoleIdsForPerms = Array.from(new Set([...allAssignedRoleIds, ...legacyRoleIds]));
    const legacyRankById = new Map<string, number>(legacyRankRows.map((r) => [r.id, r.rankLevel]));

    const rolePermRows =
      !isDirectoryScope && !isSummaryView && combinedRoleIdsForPerms.length > 0
        ? await db
            .select({
              roleId: rolePermissions.roleId,
              permissionCode: rolePermissions.permissionCode,
            })
            .from(rolePermissions)
            .where(inArray(rolePermissions.roleId, combinedRoleIdsForPerms))
        : [];

    const permsByRoleId = new Map<string, string[]>();
    for (const rp of rolePermRows) {
      const list = permsByRoleId.get(rp.roleId) || [];
      list.push(rp.permissionCode);
      permsByRoleId.set(rp.roleId, list);
    }

    const userRolesMap = new Map<string, { id: string; name: string; rankLevel: number }[]>();
    for (const row of assignedRoleRows) {
      const list = userRolesMap.get(row.userId) || [];
      list.push({ id: row.roleId, name: row.roleName, rankLevel: row.rankLevel });
      userRolesMap.set(row.userId, list);
    }

    // Salary & sensitive PII redaction (reuses request-memoized effective permissions)
    const hasSalaryAccess = isDirectoryScope
      ? false
      : await hasRoleOrPermission(
          request.user.userId,
          ["admin", "hr", "payroll", "finance", "director", "c_level"],
          ["employees:salary:view"],
          { isJwtOrgAdmin: Boolean(request.user.isOrgAdmin), request }
        );

    const sanitizedList = employeeList.map((emp) => {
      const empRoles = userRolesMap.get(emp.id) || [];
      const computedRoleRank =
        empRoles.length > 0
          ? Math.min(...empRoles.map((r) => r.rankLevel))
          : emp.roleId
            ? legacyRankById.get(emp.roleId) ?? null
            : null;
      const computedRankLevel = emp.orgRank ?? computedRoleRank;

      if (isDirectoryScope) {
        return {
          id: emp.id,
          employeeCode: emp.employeeCode,
          name: emp.name,
          email: emp.email,
          phone: emp.phone,
          avatarUrl: emp.avatarUrl,
          role: emp.role,
          isOrgAdmin: emp.isOrgAdmin,
          orgRank: emp.orgRank ?? null,
          rankLevel: computedRankLevel,
          departmentId: emp.departmentId,
          departmentName: emp.departmentName,
          branchId: emp.branchId,
          branchName: emp.branchName,
          designation: emp.designation,
          managerId: emp.managerId,
          managerName: emp.managerName,
          active: emp.active,
          ...(visiblePresenceIdSet.has(emp.id) ? {
            todayPresence: {
              attendance: attendanceByUser.get(emp.id) ?? null,
              approvedLeave: leaveByUser.get(emp.id) ?? null,
            },
          } : {}),
        };
      }

      const empRoleIds = empRoles.length > 0 ? empRoles.map((r) => r.id) : emp.roleId ? [emp.roleId] : [];

      if (isSummaryView) {
        return {
          id: emp.id,
          employeeCode: emp.employeeCode,
          name: emp.name,
          email: emp.email,
          phone: emp.phone,
          avatarUrl: emp.avatarUrl,
          role: emp.role,
          roleId: empRoleIds[0] ?? null,
          roleIds: empRoleIds,
          roles: empRoles.map(({ id, name }) => ({ id, name })),
          isOrgAdmin: emp.isOrgAdmin,
          departmentId: emp.departmentId,
          departmentName: emp.departmentName,
          branchId: emp.branchId,
          branchName: emp.branchName,
          designation: emp.designation,
          orgRank: emp.orgRank ?? null,
          rankLevel: computedRankLevel,
          managerId: emp.managerId,
          managerName: emp.managerName,
          employmentType: emp.employmentType,
          employmentStatus: emp.employmentStatus,
          startDate: emp.startDate,
          nrcNumber: emp.nrcNumber,
          ssbNumber: emp.ssbNumber,
          ...(hasSalaryAccess ? { baseSalary: emp.baseSalary } : {}),
          active: emp.active,
          version: emp.version,
          createdAt: emp.createdAt,
        };
      }

      const empPerms = Array.from(
        new Set(empRoleIds.flatMap((rid) => permsByRoleId.get(rid) || []))
      );

      const enriched = {
        ...emp,
        orgRank: emp.orgRank ?? null,
        roleId: empRoleIds[0] ?? null,
        roleIds: empRoleIds,
        roles: empRoles.map(({ id, name }) => ({ id, name })),
        rankLevel: computedRankLevel,
        permissions: empPerms,
      };

      if (!hasSalaryAccess) {
        const {
          baseSalary,
          allowances,
          allowanceBreakdown,
          bankName,
          bankAccountHolderName,
          bankAccountNumber,
          ...rest
        } = enriched;
        return rest;
      }
      return enriched;
    });

    return reply.send({
      count: totalCount,
      limit,
      offset,
      employees: sanitizedList,
    });
  });

  // 1c. Get Single Employee Full Detail (PII, emergency contact, bank/salary if permitted, roles & permissions)
  app.get<{ Params: { id: string } }>(
    "/:id",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "User is not associated with an organization" });
      }

      const targetId = request.params.id;
      const [[emp], callerEffective] = await Promise.all([
        db
          .select({
            id: users.id,
            employeeCode: users.employeeCode,
            name: users.name,
            email: users.email,
            phone: users.phone,
            avatarUrl: users.avatarUrl,
            role: users.role,
            roleId: users.roleId,
            isOrgAdmin: users.isOrgAdmin,
            permissions: users.permissions,
            departmentId: users.departmentId,
            departmentName: users.departmentName,
            branchId: users.branchId,
            branchName: officeLocations.name,
            designation: users.designation,
            orgRank: users.orgRank,
            managerId: users.managerId,
            managerName: users.managerName,
            employmentType: users.employmentType,
            employmentStatus: users.employmentStatus,
            startDate: users.startDate,
            probationEndDate: users.probationEndDate,
            dateOfBirth: users.dateOfBirth,
            gender: users.gender,
            maritalStatus: users.maritalStatus,
            personalEmail: users.personalEmail,
            currentAddress: users.currentAddress,
            emergencyContactName: users.emergencyContactName,
            emergencyContactRelationship: users.emergencyContactRelationship,
            emergencyContactPhone: users.emergencyContactPhone,
            nrcNumber: users.nrcNumber,
            ssbNumber: users.ssbNumber,
            bankName: users.bankName,
            bankAccountHolderName: users.bankAccountHolderName,
            bankAccountNumber: users.bankAccountNumber,
            baseSalary: users.baseSalary,
            allowances: users.allowances,
            allowanceBreakdown: users.allowanceBreakdown,
            active: users.active,
            version: users.version,
            createdAt: users.createdAt,
          })
          .from(users)
          .leftJoin(officeLocations, eq(users.branchId, officeLocations.id))
          .where(and(eq(users.id, targetId), eq(users.orgId, orgId)))
          .limit(1),
        getUserEffectivePermissions(request.user.userId, request),
      ]);

      if (!emp) {
        return reply.status(404).send({ message: "Employee not found" });
      }

      const isSelf = emp.id === request.user.userId;
      const isDirectReport = emp.managerId === request.user.userId;
      const hasOrgScope = hasAnyEffectivePermission(callerEffective, [
        "employees:view_all",
        "employees:manage",
      ]);

      if (!isSelf && !isDirectReport && !hasOrgScope) {
        return reply.status(403).send({ message: "Access denied" });
      }

      const [assignedRoleRows, legacyRoleRows] = await Promise.all([
        db
          .select({
            roleId: roles.id,
            roleName: roles.name,
            rankLevel: roles.rankLevel,
          })
          .from(userRoles)
          .innerJoin(roles, eq(userRoles.roleId, roles.id))
          .where(eq(userRoles.userId, emp.id)),
        emp.roleId
          ? db
              .select({ id: roles.id, rankLevel: roles.rankLevel })
              .from(roles)
              .where(eq(roles.id, emp.roleId))
              .limit(1)
          : Promise.resolve([]),
      ]);

      const empRoleIds =
        assignedRoleRows.length > 0
          ? assignedRoleRows.map((r) => r.roleId)
          : emp.roleId
            ? [emp.roleId]
            : [];

      const [rolePermRows, hasSalaryAccess] = await Promise.all([
        empRoleIds.length > 0
          ? db
              .select({ permissionCode: rolePermissions.permissionCode })
              .from(rolePermissions)
              .where(inArray(rolePermissions.roleId, empRoleIds))
          : Promise.resolve([]),
        isSelf
          ? Promise.resolve(true)
          : hasRoleOrPermission(
              request.user.userId,
              ["admin", "hr", "payroll", "finance", "director", "c_level"],
              ["employees:salary:view"],
              { isJwtOrgAdmin: Boolean(request.user.isOrgAdmin), request },
            ),
      ]);

      const computedRoleRank =
        assignedRoleRows.length > 0
          ? Math.min(...assignedRoleRows.map((r) => r.rankLevel))
          : legacyRoleRows[0]?.rankLevel ?? null;

      const enriched = {
        ...emp,
        orgRank: emp.orgRank ?? null,
        roleId: empRoleIds[0] ?? null,
        roleIds: empRoleIds,
        roles: assignedRoleRows.map(({ roleId, roleName }) => ({ id: roleId, name: roleName })),
        rankLevel: emp.orgRank ?? computedRoleRank,
        permissions: Array.from(new Set(rolePermRows.map((rp) => rp.permissionCode))),
      };

      if (!hasSalaryAccess) {
        const {
          baseSalary,
          allowances,
          allowanceBreakdown,
          bankName,
          bankAccountHolderName,
          bankAccountNumber,
          ...rest
        } = enriched;
        return reply.send({ employee: rest });
      }

      return reply.send({ employee: enriched });
    },
  );

  // 2. Provision New Employee (HR & Admin Only - Web Only)
  app.post<{
    Body: {
      name: string;
      email: string;
      employeeCode: string;
      initialPassword: string;
      role?: string;
      roleId?: string;
      roleIds?: string[];
      departmentId?: string;
      branchId?: string;
      shiftId?: string;
      designation?: string;
      orgRank?: number | null;
      managerId?: string;
      employmentType?: string;
      employmentStatus?: string;
      probationEndDate?: string;
      baseSalary?: string;
      allowances?: string;
      allowanceBreakdown?: AllowanceBreakdown;
      startDate?: string;
      dateOfBirth?: string;
      gender?: string;
      maritalStatus?: string;
      personalEmail?: string;
      currentAddress?: string;
      emergencyContactName?: string;
      emergencyContactRelationship?: string;
      emergencyContactPhone?: string;
      nrcNumber?: string;
      ssbNumber?: string;
      phone?: string;
      avatarUrl?: string;
      bankName?: string;
      bankAccountHolderName?: string;
      bankAccountNumber?: string;
    };
  }>("/", { preHandler: [authenticate, authorizeRoleOrPermission(["admin", "hr", "c_level"], ["employees:manage"])] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    const {
      name,
      email,
      employeeCode,
      initialPassword,
      role = "employee",
      roleId,
      roleIds,
      departmentId,
      branchId,
      shiftId,
      designation,
      orgRank,
      managerId,
      employmentType = "Full-time",
      employmentStatus = "active",
      probationEndDate,
      baseSalary = "0.00",
      allowances = "0.00",
      allowanceBreakdown,
      startDate,
      dateOfBirth,
      gender,
      maritalStatus,
      personalEmail,
      currentAddress,
      emergencyContactName,
      emergencyContactRelationship,
      emergencyContactPhone,
      nrcNumber,
      ssbNumber,
      phone,
      avatarUrl,
      bankName,
      bankAccountHolderName,
      bankAccountNumber,
    } = request.body || {};

    if (!name || !email || !employeeCode || !branchId || !departmentId || !shiftId) {
      return reply.status(400).send({
        message: "name, email, employeeCode, branchId, departmentId, and shiftId are required",
      });
    }
    const resolvedInitialPassword = initialPassword?.trim() || "password123";

    const avatarError = validateAvatarUrl(avatarUrl);
    if (avatarError) {
      return reply.status(400).send({ message: avatarError });
    }

    // Check unique email
    const [existing] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    if (existing) {
      return reply.status(409).send({ message: "An employee with this email already exists" });
    }

    // Validate branch belongs to org
    const [branch] = await db
      .select({ id: officeLocations.id })
      .from(officeLocations)
      .where(and(eq(officeLocations.id, branchId), eq(officeLocations.orgId, orgId)))
      .limit(1);

    if (!branch) {
      return reply.status(400).send({ message: "Selected office location does not belong to your organization." });
    }

    // Resolve and validate department belongs to org
    const [dept] = await db
      .select()
      .from(departments)
      .where(and(eq(departments.id, departmentId), eq(departments.orgId, orgId)))
      .limit(1);

    if (!dept) {
      return reply.status(400).send({ message: "Selected department does not belong to your organization." });
    }
    const resolvedDepartmentName = dept.name;

    // Validate shift belongs to org
    const [shift] = await db
      .select({ id: shifts.id })
      .from(shifts)
      .where(and(eq(shifts.id, shiftId), eq(shifts.orgId, orgId)))
      .limit(1);

    if (!shift) {
      return reply.status(400).send({ message: "Selected shift does not belong to your organization." });
    }

    // Resolve & validate manager
    let resolvedManagerName: string | null = null;
    if (managerId) {
      const mgrCheck = await validateManagerAssignment(orgId, null, managerId);
      if (!mgrCheck.ok) {
        return reply.status(mgrCheck.status).send({ message: mgrCheck.message });
      }
      resolvedManagerName = mgrCheck.managerName;
    }

    // Hash initial password
    const { validIds: resolvedRoleIds, invalidCount } = await resolveOrgRoleIds(orgId, roleIds, roleId);
    if (invalidCount > 0) {
      return reply.status(400).send({ message: "One or more selected roles do not belong to your organization." });
    }

    let resolvedRoleName: string | null = null;
    if (!designation && resolvedRoleIds[0]) {
      const [primaryRoleRow] = await db
        .select({ name: roles.name })
        .from(roles)
        .where(eq(roles.id, resolvedRoleIds[0]))
        .limit(1);
      resolvedRoleName = primaryRoleRow?.name ?? null;
    }

    const passwordHash = resolvedInitialPassword;

    // Atomic employee creation, multi-role assignment & leave balance allocation via Drizzle Transaction
    const newEmployee = await db.transaction(async (tx) => {
      // 1. Insert employee (strict role-only: permissions column stays null)
      const [emp] = await tx
        .insert(users)
        .values({
          orgId,
          isOrgAdmin: false,
          branchId: branchId || null,
          employeeCode,
          name,
          email,
          passwordHash,
          tempPassword: resolvedInitialPassword,
          phone: phone || null,
          avatarUrl: avatarUrl?.trim() || null,
          role: role.toLowerCase(),
          roleId: resolvedRoleIds[0] || null,
          permissions: null,
          departmentId: departmentId || null,
          departmentName: resolvedDepartmentName,
          designation: designation || resolvedRoleName || defaultDesignationForRole(role),
          orgRank: typeof orgRank === "number" ? orgRank : null,
          managerId: managerId || null,
          managerName: resolvedManagerName,
          employmentType: employmentType || "Full-time",
          employmentStatus: employmentStatus || "active",
          startDate: startDate || new Date().toISOString().split("T")[0],
          probationEndDate: probationEndDate || null,
          dateOfBirth: dateOfBirth || null,
          gender: gender || null,
          maritalStatus: maritalStatus || null,
          personalEmail: personalEmail || null,
          currentAddress: currentAddress || null,
          emergencyContactName: emergencyContactName || null,
          emergencyContactRelationship: emergencyContactRelationship || null,
          emergencyContactPhone: emergencyContactPhone || null,
          baseSalary,
          allowances: computeAllowancesTotal(allowanceBreakdown, allowances),
          allowanceBreakdown: allowanceBreakdown || null,
          nrcNumber: nrcNumber || null,
          ssbNumber: ssbNumber || null,
          bankName: bankName || null,
          bankAccountHolderName: bankAccountHolderName || null,
          bankAccountNumber: bankAccountNumber || null,
          active: employmentStatus === "active",
          mustChangePassword: true,
        })
        .returning();

      // 2. Assign composable roles in user_roles junction table
      if (resolvedRoleIds.length > 0) {
        await tx.insert(userRoles).values(
          resolvedRoleIds.map((rId) => ({
            userId: emp.id,
            roleId: rId,
          }))
        );
      }

      // 3. Auto-allocate initial leave balances for the current calendar year from org leave_policies
      const currentYear = new Date().getFullYear();
      const orgPolicies = await tx
        .select({ leaveType: leavePolicies.leaveType, annualEntitlement: leavePolicies.annualEntitlement })
        .from(leavePolicies)
        .where(eq(leavePolicies.orgId, orgId));
      await tx.insert(leaveBalances).values(buildDefaultLeaveBalances(orgId, emp.id, currentYear, orgPolicies));

      // 4. Assign shift in shift_assignments
      await tx.insert(shiftAssignments).values({
        userId: emp.id,
        shiftId: shift.id,
        effectiveFrom: emp.startDate || new Date().toISOString().split("T")[0],
      });

      return emp;
    });

    const resolvedPermissions = await getPermissionsForRoleIds(resolvedRoleIds);
    await cacheService.del(`org_chart:${orgId}`);

    return reply.status(201).send({
      message: "Employee provisioned successfully with standard annual leave allocations",
      employee: {
        id: newEmployee.id,
        employeeCode: newEmployee.employeeCode,
        version: newEmployee.version,
        name: newEmployee.name,
        email: newEmployee.email,
        role: newEmployee.role,
        roleId: newEmployee.roleId,
        roleIds: resolvedRoleIds,
        permissions: resolvedPermissions,
        department: newEmployee.departmentName,
        designation: newEmployee.designation,
        reportingManager: newEmployee.managerName,
        baseSalary: newEmployee.baseSalary,
        currency: "MMK",
        startDate: newEmployee.startDate,
        mustChangePassword: newEmployee.mustChangePassword,
      },
    });
  });


  // 3. Update Employee Profile (HR & Admin Only - With Optimistic Concurrency Control)
  app.put<{
    Params: { id: string };
    Body: {
      name?: string;
      email?: string;
      phone?: string;
      role?: string;
      roleId?: string;
      roleIds?: string[];
      departmentId?: string;
      branchId?: string | null;
      designation?: string;
      orgRank?: number | null;
      managerId?: string | null;
      employmentType?: string;
      employmentStatus?: string;
      startDate?: string;
      probationEndDate?: string | null;
      dateOfBirth?: string | null;
      gender?: string | null;
      maritalStatus?: string | null;
      personalEmail?: string | null;
      currentAddress?: string | null;
      emergencyContactName?: string | null;
      emergencyContactRelationship?: string | null;
      emergencyContactPhone?: string | null;
      nrcNumber?: string | null;
      ssbNumber?: string | null;
      avatarUrl?: string | null;
      bankName?: string | null;
      bankAccountHolderName?: string | null;
      bankAccountNumber?: string | null;
      baseSalary?: string;
      allowances?: string;
      allowanceBreakdown?: AllowanceBreakdown | null;
      active?: boolean;
      version?: number;
    };
  }>("/:id", { preHandler: [authenticate, authorizeRoleOrPermission(["admin", "hr", "c_level"], ["employees:manage", "employees:suspend"])] }, async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;
    const body = request.body || {};

    const avatarError = validateAvatarUrl(body.avatarUrl);
    if (avatarError) {
      return reply.status(400).send({ message: avatarError });
    }

    const [existing] = await db
      .select()
      .from(users)
      .where(and(eq(users.id, id), orgId ? eq(users.orgId, orgId) : undefined))
      .limit(1);

    if (!existing) {
      return reply.status(404).send({ message: "Employee not found" });
    }

    // OCC Version Check
    if (typeof body.version === "number" && existing.version !== body.version) {
      return reply.status(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Data has been modified by another user. Please refresh the page to load the latest changes.",
        currentVersion: existing.version,
      });
    }

    let resolvedDepartmentName = existing.departmentName;
    if (body.departmentId && body.departmentId !== existing.departmentId) {
      const [dept] = await db.select().from(departments).where(eq(departments.id, body.departmentId)).limit(1);
      if (dept) resolvedDepartmentName = dept.name;
    }

    let resolvedManagerName = existing.managerName;
    if (body.managerId === null) {
      resolvedManagerName = null;
    } else if (body.managerId && body.managerId !== existing.managerId) {
      const targetOrgId = orgId || existing.orgId;
      if (targetOrgId) {
        const mgrCheck = await validateManagerAssignment(targetOrgId, id, body.managerId);
        if (!mgrCheck.ok) {
          return reply.status(mgrCheck.status).send({ message: mgrCheck.message });
        }
        resolvedManagerName = mgrCheck.managerName;
      }
    }

    let nextStatus = body.employmentStatus ?? existing.employmentStatus;
    if (body.employmentStatus === undefined && typeof body.active === "boolean") {
      if (!body.active && existing.employmentStatus === "active") {
        nextStatus = "suspended";
      } else if (body.active && existing.employmentStatus === "suspended") {
        nextStatus = "active";
      }
    }

    const isDeactivating =
      nextStatus === "resigned" ||
      nextStatus === "terminated" ||
      nextStatus === "suspended";
    const nextActive = isDeactivating
      ? false
      : nextStatus === "active" && body.employmentStatus === "active"
        ? true
        : typeof body.active === "boolean"
          ? body.active
          : existing.active;

    const nextAllowances =
      body.allowanceBreakdown !== undefined
        ? computeAllowancesTotal(body.allowanceBreakdown, body.allowances ?? existing.allowances ?? "0.00")
        : body.allowances ?? existing.allowances;

    const hasRoleUpdate = body.roleIds !== undefined || body.roleId !== undefined;
    let resolvedRoleIds: string[] = [];
    let resolvedRoleName: string | null = null;
    if (hasRoleUpdate) {
      const targetOrgId = orgId || existing.orgId;
      if (targetOrgId) {
        const res = await resolveOrgRoleIds(targetOrgId, body.roleIds, body.roleId);
        if (res.invalidCount > 0) {
          return reply.status(400).send({ message: "One or more selected roles do not belong to your organization." });
        }
        resolvedRoleIds = res.validIds;
        resolvedRoleName = res.primaryRoleName;
      }
    }

    const nextRole =
      hasRoleUpdate && resolvedRoleName
        ? resolveBaseRoleCode(resolvedRoleName, body.role ? body.role.toLowerCase() : existing.role)
        : body.role
          ? body.role.toLowerCase()
          : existing.role;

    const updateCondition =
      typeof body.version === "number"
        ? and(eq(users.id, id), eq(users.version, body.version))
        : eq(users.id, id);

    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({
          name: body.name ?? existing.name,
          email: body.email ?? existing.email,
          phone: body.phone !== undefined ? body.phone : existing.phone,
          role: nextRole,
          roleId: hasRoleUpdate ? (resolvedRoleIds[0] || null) : existing.roleId,
          permissions: null,
          departmentId: body.departmentId ?? existing.departmentId,
          departmentName: resolvedDepartmentName,
          branchId: body.branchId !== undefined ? body.branchId : existing.branchId,
          designation: body.designation ?? existing.designation,
          orgRank: body.orgRank !== undefined ? body.orgRank : existing.orgRank,
          managerId: body.managerId !== undefined ? body.managerId : existing.managerId,
          managerName: resolvedManagerName,
          employmentType: body.employmentType ?? existing.employmentType,
          employmentStatus: nextStatus,
          startDate: body.startDate ?? existing.startDate,
          probationEndDate: body.probationEndDate !== undefined ? body.probationEndDate : existing.probationEndDate,
          dateOfBirth: body.dateOfBirth !== undefined ? body.dateOfBirth : existing.dateOfBirth,
          gender: body.gender !== undefined ? body.gender : existing.gender,
          maritalStatus: body.maritalStatus !== undefined ? body.maritalStatus : existing.maritalStatus,
          personalEmail: body.personalEmail !== undefined ? body.personalEmail : existing.personalEmail,
          currentAddress: body.currentAddress !== undefined ? body.currentAddress : existing.currentAddress,
          emergencyContactName: body.emergencyContactName !== undefined ? body.emergencyContactName : existing.emergencyContactName,
          emergencyContactRelationship: body.emergencyContactRelationship !== undefined ? body.emergencyContactRelationship : existing.emergencyContactRelationship,
          emergencyContactPhone: body.emergencyContactPhone !== undefined ? body.emergencyContactPhone : existing.emergencyContactPhone,
          nrcNumber: body.nrcNumber !== undefined ? body.nrcNumber : existing.nrcNumber,
          ssbNumber: body.ssbNumber !== undefined ? body.ssbNumber : existing.ssbNumber,
          avatarUrl: body.avatarUrl !== undefined ? (body.avatarUrl?.trim() || null) : existing.avatarUrl,
          bankName: body.bankName !== undefined ? body.bankName : existing.bankName,
          bankAccountHolderName: body.bankAccountHolderName !== undefined ? body.bankAccountHolderName : existing.bankAccountHolderName,
          bankAccountNumber: body.bankAccountNumber !== undefined ? body.bankAccountNumber : existing.bankAccountNumber,
          baseSalary: body.baseSalary ?? existing.baseSalary,
          allowances: nextAllowances,
          allowanceBreakdown: body.allowanceBreakdown !== undefined ? body.allowanceBreakdown : existing.allowanceBreakdown,
          active: nextActive,
          version: sql`${users.version} + 1`,
          updatedAt: new Date(),
        })
        .where(updateCondition)
        .returning();

      if (row && hasRoleUpdate) {
        await tx.delete(userRoles).where(eq(userRoles.userId, id));
        if (resolvedRoleIds.length > 0) {
          await tx.insert(userRoles).values(
            resolvedRoleIds.map((rId) => ({
              userId: id,
              roleId: rId,
            }))
          );
        }
      }

      if (row && hasRoleUpdate) {
        await invalidateUserPermissionsCache(id);
      }
      if (row && body.name && body.name !== existing.name && row.orgId) {
        await tx
          .update(users)
          .set({ managerName: row.name })
          .where(and(eq(users.orgId, row.orgId), eq(users.managerId, id)));
      }

      if (row && !nextActive) {
        await tx
          .update(refreshTokens)
          .set({ isRevoked: true })
          .where(eq(refreshTokens.userId, id));
      }

      return row;
    });

    if (!updated) {
      const [current] = await db.select().from(users).where(eq(users.id, id)).limit(1);
      if (current) {
        return reply.status(409).send({
          statusCode: 409,
          error: "Conflict",
          message: "Data has been modified by another user. Please refresh the page to load the latest changes.",
          currentVersion: current.version,
        });
      }
      return reply.status(404).send({ message: "Employee not found" });
    }

    const finalRoleIds = hasRoleUpdate
      ? resolvedRoleIds
      : (
          await db
            .select({ roleId: userRoles.roleId })
            .from(userRoles)
            .where(eq(userRoles.userId, id))
        ).map((r) => r.roleId);
    const effectiveRoleIds = finalRoleIds.length > 0 ? finalRoleIds : updated.roleId ? [updated.roleId] : [];
    const resolvedPermissions = await getPermissionsForRoleIds(effectiveRoleIds);
    if (updated.orgId) {
      await cacheService.del(`org_chart:${updated.orgId}`);
    }

    return reply.send({
      message: "Employee updated successfully",
      employee: {
        id: updated.id,
        employeeCode: updated.employeeCode,
        version: updated.version,
        name: updated.name,
        email: updated.email,
        avatarUrl: updated.avatarUrl || undefined,
        role: updated.role,
        roleId: updated.roleId,
        roleIds: effectiveRoleIds,
        permissions: resolvedPermissions,
        department: updated.departmentName,
        designation: updated.designation,
        reportingManager: updated.managerName,
        employmentType: updated.employmentType,
        employmentStatus: updated.employmentStatus,
        baseSalary: updated.baseSalary,
        allowances: updated.allowances,
        allowanceBreakdown: updated.allowanceBreakdown,
        currency: "MMK",
        active: updated.active,
      },
    });
  });

  // 3b. Permanently Delete Employee (Permission-Gated: employees:delete)
  app.delete<{ Params: { id: string } }>(
    "/:id",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(["admin", "c_level"], ["employees:delete"]),
      ],
    },
    async (request, reply) => {
      const { id } = request.params;
      const actorId = request.user.userId;
      const actorOrgId = request.user.orgId;
      const isSuperadmin = request.user.role === "superadmin";

      if (id === actorId) {
        return reply
          .status(400)
          .send({ message: "You cannot delete your own account." });
      }

      const [existing] = await db
        .select()
        .from(users)
        .where(eq(users.id, id))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ message: "Employee not found" });
      }

      if (!isSuperadmin && existing.orgId !== actorOrgId) {
        return reply
          .status(403)
          .send({ message: "Cannot delete an employee from another organization." });
      }

      if (existing.isOrgAdmin || existing.role === "superadmin") {
        return reply
          .status(403)
          .send({ message: "Organization admin accounts cannot be deleted." });
      }

      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ managerId: null, managerName: null, updatedAt: new Date() })
          .where(eq(users.managerId, id));

        await tx
          .update(attendanceRecords)
          .set({ regularizedBy: null })
          .where(eq(attendanceRecords.regularizedBy, id));
        await tx
          .update(overtimeRecords)
          .set({ approvedBy: null })
          .where(eq(overtimeRecords.approvedBy, id));
        await tx
          .update(leaveRequests)
          .set({ approverId: null })
          .where(eq(leaveRequests.approverId, id));
        await tx
          .update(leaveRequests)
          .set({ hrVerifiedBy: null })
          .where(eq(leaveRequests.hrVerifiedBy, id));
        await tx
          .update(leaveRequests)
          .set({ hrOverrideById: null })
          .where(eq(leaveRequests.hrOverrideById, id));
        await tx
          .update(leaveAuditLogs)
          .set({ actorId: null })
          .where(eq(leaveAuditLogs.actorId, id));
        await tx
          .update(performanceReviews)
          .set({ reviewerId: null })
          .where(eq(performanceReviews.reviewerId, id));
        await tx
          .update(payRuns)
          .set({ approvedBy: null })
          .where(eq(payRuns.approvedBy, id));

        await tx.delete(users).where(eq(users.id, id));
      });

      await invalidateUserPermissionsCache(id);
      if (existing.orgId) {
        await cacheService.del(`org_chart:${existing.orgId}`);
      }

      return reply.send({
        message: "Employee deleted successfully",
        id,
      });
    }
  );

  // 4. Bulk Import Employees (HR & Admin Only)
  app.post<{
    Body: {
      employees: Array<{
        name: string;
        email: string;
        employeeCode?: string;
        phone?: string;
        nrcNumber?: string;
        dateOfBirth?: string;
        gender?: string;
        maritalStatus?: string;
        personalEmail?: string;
        currentAddress?: string;
        emergencyContactName?: string;
        emergencyContactRelationship?: string;
        emergencyContactPhone?: string;
        designation?: string;
        departmentName?: string;
        branchName?: string;
        shiftName?: string;
        employmentType?: string;
        startDate?: string;
        probationEndDate?: string;
        managerEmail?: string;
        managerCode?: string;
        role?: string;
        baseSalary?: string | number;
        transportAllowance?: string | number;
        mealAllowance?: string | number;
        otherAllowance?: string | number;
        bankName?: string;
        bankAccountHolderName?: string;
        bankAccountNumber?: string;
      }>;
    };
  }>("/bulk", { preHandler: [authenticate, authorizeRoleOrPermission(["admin", "hr", "c_level"], ["employees:manage"])] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    const rows = request.body?.employees;
    if (!Array.isArray(rows) || rows.length === 0) {
      return reply.status(400).send({ message: "employees array is required and cannot be empty" });
    }
    if (rows.length > 500) {
      return reply.status(400).send({ message: "Maximum 500 employees per bulk import batch" });
    }

    const candidateEmails = Array.from(
      new Set(
        rows
          .map((r) => r.email?.trim().toLowerCase())
          .filter((v): v is string => Boolean(v)),
      ),
    );
    const candidateCodes = Array.from(
      new Set(
        rows
          .map((r) => r.employeeCode?.trim().toLowerCase())
          .filter((v): v is string => Boolean(v)),
      ),
    );

    const [orgDepts, orgBranches, orgShifts, orgUsers, collidingUsers, orgPolicies] = await Promise.all([
      db.select().from(departments).where(eq(departments.orgId, orgId)),
      db.select().from(officeLocations).where(eq(officeLocations.orgId, orgId)),
      db.select().from(shifts).where(eq(shifts.orgId, orgId)),
      db
        .select({ id: users.id, email: users.email, employeeCode: users.employeeCode, name: users.name })
        .from(users)
        .where(eq(users.orgId, orgId)),
      candidateEmails.length > 0 || candidateCodes.length > 0
        ? db
            .select({ email: users.email, employeeCode: users.employeeCode })
            .from(users)
            .where(
              or(
                ...(candidateEmails.length > 0
                  ? [inArray(sql<string>`lower(${users.email})`, candidateEmails)]
                  : []),
                ...(candidateCodes.length > 0
                  ? [inArray(sql<string>`lower(${users.employeeCode})`, candidateCodes)]
                  : []),
              ),
            )
        : Promise.resolve([]),
      db
        .select({ leaveType: leavePolicies.leaveType, annualEntitlement: leavePolicies.annualEntitlement })
        .from(leavePolicies)
        .where(eq(leavePolicies.orgId, orgId)),
    ]);

    const deptByName = new Map(orgDepts.map((d) => [d.name.toLowerCase(), d]));
    const branchByName = new Map(orgBranches.map((b) => [b.name.toLowerCase(), b]));
    const shiftByName = new Map(orgShifts.map((s) => [s.name.toLowerCase(), s]));
    const defaultShift = orgShifts.find((s) => s.isDefault) || orgShifts[0];
    const usedEmails = new Set([
      ...orgUsers.map((u) => u.email.toLowerCase()),
      ...collidingUsers.map((u) => u.email.toLowerCase()),
    ]);
    const usedCodes = new Set([
      ...orgUsers.map((u) => u.employeeCode.toLowerCase()),
      ...collidingUsers.map((u) => u.employeeCode.toLowerCase()),
    ]);
    const userByEmail = new Map(orgUsers.map((u) => [u.email.toLowerCase(), u]));
    const userByCode = new Map(orgUsers.map((u) => [u.employeeCode.toLowerCase(), u]));

    const skipped: Array<{ row: number; email?: string; reason: string }> = [];
    const credentials: Array<{ name: string; email: string; employeeCode: string; tempPassword: string }> = [];
    const currentYear = new Date().getFullYear();

    await db.transaction(async (tx) => {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const rowNum = i + 1;
        const cleanName = row.name?.trim();
        const cleanEmail = row.email?.trim().toLowerCase();

        if (!cleanName || !cleanEmail) {
          skipped.push({ row: rowNum, email: row.email, reason: "Missing required name or email" });
          continue;
        }
        if (usedEmails.has(cleanEmail)) {
          skipped.push({ row: rowNum, email: cleanEmail, reason: "Duplicate email already exists" });
          continue;
        }

        let code = row.employeeCode?.trim() || `EMP-${Math.floor(10000 + Math.random() * 89999)}`;
        while (usedCodes.has(code.toLowerCase())) {
          code = `EMP-${Math.floor(10000 + Math.random() * 89999)}`;
        }

        const dept = row.departmentName ? deptByName.get(row.departmentName.trim().toLowerCase()) : undefined;
        const branch = row.branchName ? branchByName.get(row.branchName.trim().toLowerCase()) : undefined;
        const shift = row.shiftName
          ? shiftByName.get(row.shiftName.trim().toLowerCase())
          : defaultShift;

        if (!branch) {
          skipped.push({
            row: rowNum,
            email: cleanEmail,
            reason: row.branchName ? `Office "${row.branchName}" not found` : "Missing required branchName (Office)",
          });
          continue;
        }
        if (!dept) {
          skipped.push({
            row: rowNum,
            email: cleanEmail,
            reason: row.departmentName ? `Department "${row.departmentName}" not found` : "Missing required departmentName (Department)",
          });
          continue;
        }
        if (!shift) {
          skipped.push({
            row: rowNum,
            email: cleanEmail,
            reason: row.shiftName ? `Shift "${row.shiftName}" not found` : "No shift available for organization",
          });
          continue;
        }

        usedEmails.add(cleanEmail);
        usedCodes.add(code.toLowerCase());

        const tempPassword = "password123";
        const mgr =
          (row.managerEmail && userByEmail.get(row.managerEmail.trim().toLowerCase())) ||
          (row.managerCode && userByCode.get(row.managerCode.trim().toLowerCase())) ||
          undefined;

        const breakdown: AllowanceBreakdown = {
          transport: Number(row.transportAllowance) || 0,
          meal: Number(row.mealAllowance) || 0,
          other: Number(row.otherAllowance) || 0,
        };
        const totalAllowances = computeAllowancesTotal(breakdown, "0.00");

        const [inserted] = await tx
          .insert(users)
          .values({
            orgId,
            isOrgAdmin: false,
            branchId: branch?.id || null,
            employeeCode: code,
            name: cleanName,
            email: cleanEmail,
            passwordHash: tempPassword,
            tempPassword,
            mustChangePassword: true,
            phone: row.phone?.trim() || null,
            role: (row.role || "employee").toLowerCase(),
            departmentId: dept?.id || null,
            departmentName: dept?.name || row.departmentName?.trim() || null,
            designation: row.designation?.trim() || defaultDesignationForRole(row.role),
            managerId: mgr?.id || null,
            managerName: mgr?.name || null,
            employmentType: row.employmentType?.trim() || "Full-time",
            employmentStatus: "active",
            startDate: row.startDate || new Date().toISOString().split("T")[0],
            probationEndDate: row.probationEndDate || null,
            dateOfBirth: row.dateOfBirth || null,
            gender: row.gender?.trim() || null,
            maritalStatus: row.maritalStatus?.trim() || null,
            personalEmail: row.personalEmail?.trim() || null,
            currentAddress: row.currentAddress?.trim() || null,
            emergencyContactName: row.emergencyContactName?.trim() || null,
            emergencyContactRelationship: row.emergencyContactRelationship?.trim() || null,
            emergencyContactPhone: row.emergencyContactPhone?.trim() || null,
            nrcNumber: row.nrcNumber?.trim() || null,
            bankName: row.bankName?.trim() || null,
            bankAccountHolderName: row.bankAccountHolderName?.trim() || null,
            bankAccountNumber: row.bankAccountNumber?.trim() || null,
            baseSalary: String(Number(row.baseSalary) || 0),
            allowances: totalAllowances,
            allowanceBreakdown: breakdown,
            active: true,
          })
          .returning({ id: users.id, name: users.name, email: users.email, employeeCode: users.employeeCode });

        await tx.insert(leaveBalances).values(buildDefaultLeaveBalances(orgId, inserted.id, currentYear, orgPolicies));

        if (shift) {
          await tx.insert(shiftAssignments).values({
            userId: inserted.id,
            shiftId: shift.id,
            effectiveFrom: row.startDate || new Date().toISOString().split("T")[0],
          });
        }

        userByEmail.set(inserted.email.toLowerCase(), inserted);
        userByCode.set(inserted.employeeCode.toLowerCase(), inserted);
        credentials.push({
          name: inserted.name,
          email: inserted.email,
          employeeCode: inserted.employeeCode,
          tempPassword,
        });
      }
    });

    await cacheService.del(`org_chart:${orgId}`);

    return reply.status(201).send({
      message: `Bulk import completed: ${credentials.length} created, ${skipped.length} skipped`,
      createdCount: credentials.length,
      skippedCount: skipped.length,
      skipped,
      credentials,
    });
  });

  // 5. Reset Employee Password (Strictly Org Admin Only)
  app.post<{
    Params: { id: string };
  }>(
    "/:id/reset-password",
    { preHandler: [authenticate, authorizePermission("employees:reset_password")] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      const { id } = request.params;

      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }

      const [target] = await db
        .select({
          id: users.id,
          name: users.name,
          email: users.email,
          role: users.role,
          isOrgAdmin: users.isOrgAdmin,
        })
        .from(users)
        .where(and(eq(users.id, id), eq(users.orgId, orgId)))
        .limit(1);

      if (!target) {
        return reply.status(404).send({ message: "Employee not found" });
      }

      if (target.role?.toLowerCase() === "superadmin" || target.isOrgAdmin) {
        return reply.status(403).send({
          message: "Cannot reset password for a protected administrator account.",
        });
      }

      const defaultPassword = "password123";
      const passwordHash = await bcrypt.hash(defaultPassword, 10);

      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({
            passwordHash,
            tempPassword: defaultPassword,
            mustChangePassword: true,
            updatedAt: new Date(),
          })
          .where(and(eq(users.id, target.id), eq(users.orgId, orgId)));

        // Revoke active refresh tokens so user must re-authenticate and change password
        await tx
          .update(refreshTokens)
          .set({ isRevoked: true })
          .where(eq(refreshTokens.userId, target.id));
      });

      return reply.send({
        message: `Password reset to default for ${target.name}. They must change it on next sign-in.`,
        userId: target.id,
        email: target.email,
        mustChangePassword: true,
      });
    },
  );
};
