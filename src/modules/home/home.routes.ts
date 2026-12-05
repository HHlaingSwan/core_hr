import { FastifyPluginAsync } from "fastify";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { attendanceRecords } from "../../db/schema/attendance.js";
import { leaveRequests } from "../../db/schema/leaves.js";
import { roles } from "../../db/schema/permissions.js";
import { users } from "../../db/schema/users.js";
import { authenticate, getUserEffectivePermissions } from "../../middleware/auth.js";

export const homeRoutes: FastifyPluginAsync = async (app) => {
  app.get("/overview", { preHandler: [authenticate] }, async (request, reply) => {
    const userId = request.user.userId;
    const [employee] = await db
      .select({ orgId: users.orgId })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!employee?.orgId) {
      return reply.status(403).send({ message: "Organization access required" });
    }

    const effective = await getUserEffectivePermissions(userId);
    const assignedRoles = effective.roleIds.length
      ? await db
          .select({ name: roles.name, isSystemDefault: roles.isSystemDefault })
          .from(roles)
          .where(and(inArray(roles.id, effective.roleIds), eq(roles.orgId, employee.orgId)))
      : [];

    const systemRoleNames = new Set(
      assignedRoles.filter((role) => role.isSystemDefault).map((role) => role.name),
    );
    const hasExecutiveRole =
      systemRoleNames.has("Board of Directors / Managing Director") ||
      systemRoleNames.has("Executive Suite (C-Level)") ||
      (effective.roleIds.length === 0 && ["director", "c_level"].includes(effective.role));
    const isExecutive =
      !effective.isOrgAdmin &&
      hasExecutiveRole &&
      effective.permissions.includes("reports:view") &&
      effective.permissions.includes("employees:view");

    if (isExecutive) {
      const today = new Date().toISOString().slice(0, 10);
      const [[headcount], [checkedIn], [pending]] = await Promise.all([
        db.select({ count: sql<number>`count(*)::int` })
          .from(users)
          .where(and(
            eq(users.orgId, employee.orgId),
            eq(users.active, true),
            eq(users.isOrgAdmin, false),
            ne(users.role, "org_admin"),
          )),
        db.select({ count: sql<number>`count(*)::int` })
          .from(attendanceRecords)
          .where(and(
            eq(attendanceRecords.orgId, employee.orgId),
            eq(attendanceRecords.date, today),
            sql`${attendanceRecords.clockInTime} is not null`,
          )),
        db.select({ count: sql<number>`count(*)::int` })
          .from(leaveRequests)
          .where(and(eq(leaveRequests.orgId, employee.orgId), eq(leaveRequests.status, "pending_manager"))),
      ]);

      return { audience: "executive", headcount: headcount.count, checkedInToday: checkedIn.count, pendingLeaveRequests: pending.count };
    }

    const hasManagerRole = effective.role === "manager" && (
      systemRoleNames.has("Team Lead / Manager") || effective.roleIds.length === 0
    );
    if (!effective.isOrgAdmin && hasManagerRole && effective.permissions.includes("leaves:approve")) {
      const [pending] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(leaveRequests)
        .where(and(
          eq(leaveRequests.orgId, employee.orgId),
          eq(leaveRequests.approverId, userId),
          ne(leaveRequests.userId, userId),
          eq(leaveRequests.status, "pending_manager"),
        ));

      return { audience: "manager", pendingTeamApprovals: pending.count };
    }

    return { audience: "employee" };
  });
};
