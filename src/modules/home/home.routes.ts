import { FastifyPluginAsync } from "fastify";
import { and, eq, inArray, ne, sql, lte, gte, asc } from "drizzle-orm";
import { db } from "../../db/index.js";
import { attendanceRecords, attendanceRegularizations } from "../../db/schema/attendance.js";
import { leaveRequests, publicHolidays } from "../../db/schema/leaves.js";
import { roles } from "../../db/schema/permissions.js";
import { users } from "../../db/schema/users.js";
import { authenticate, getUserEffectivePermissions, hasWebDashboardPermissions } from "../../middleware/auth.js";

export const homeRoutes: FastifyPluginAsync = async (app) => {
  // Management dashboard: small, scoped database queries; no unbounded in-memory aggregation.
  app.get("/dashboard", { preHandler: [authenticate] }, async (request, reply) => {
    const { userId } = request.user;
    const [actor] = await db.select({ orgId: users.orgId, role: users.role, isOrgAdmin: users.isOrgAdmin })
      .from(users).where(eq(users.id, userId)).limit(1);
    if (!actor?.orgId) return reply.status(403).send({ message: "Organization access required" });
    const effective = await getUserEffectivePermissions(userId);
    const permissions = effective.permissions;
    if (actor.role === "employee" && !actor.isOrgAdmin && !hasWebDashboardPermissions(permissions)) {
      return reply.status(403).send({ message: "Management dashboard access required" });
    }
    const can = (permission: string) => actor.isOrgAdmin || permissions.includes("*") || permissions.includes(permission);
    const isManager = actor.role === "manager" && can("leaves:approve");
    const canSeeOrganization = actor.isOrgAdmin || (can("employees:view") && can("attendance:view"));
    const canReviewLeave = actor.isOrgAdmin || can("leaves:approve");
    const canReviewAttendance = actor.isOrgAdmin || (can("attendance:manage") && (can("employees:view_all") || can("employees:manage")));
    if (!canSeeOrganization && !isManager && !canReviewLeave && !canReviewAttendance) {
      return reply.status(403).send({ message: "Management dashboard access required" });
    }

    const orgId = actor.orgId;
    const today = new Date().toISOString().slice(0, 10);
    const scope = isManager && !actor.isOrgAdmin ? eq(users.managerId, userId) : undefined;
    const staffFilter = and(eq(users.orgId, orgId), eq(users.active, true), eq(users.isOrgAdmin, false), ne(users.role, "org_admin"), scope);
    const [headcountRow] = canSeeOrganization || isManager
      ? await db.select({ value: sql<number>`count(*)::int` }).from(users).where(staffFilter)
      : [{ value: 0 }];
    const [presenceRow] = canSeeOrganization || isManager
      ? await db.select({ value: sql<number>`count(distinct ${attendanceRecords.userId})::int` })
          .from(attendanceRecords).innerJoin(users, eq(attendanceRecords.userId, users.id))
          .where(and(staffFilter, eq(attendanceRecords.date, today), sql`${attendanceRecords.clockInTime} is not null`))
      : [{ value: 0 }];
    const leaveFilter = and(eq(leaveRequests.orgId, orgId), lte(leaveRequests.startDate, today),
      gte(leaveRequests.endDate, today), inArray(leaveRequests.status, ["approved", "pending_hr", "sent_payroll", "processing", "completed"]));
    const [awayRow] = canSeeOrganization || isManager
      ? await db.select({ value: sql<number>`count(distinct ${leaveRequests.userId})::int` })
          .from(leaveRequests).innerJoin(users, eq(leaveRequests.userId, users.id))
          .where(and(leaveFilter, staffFilter))
      : [{ value: 0 }];
    const peopleOut = canSeeOrganization || isManager
      ? await db.select({ id: leaveRequests.id, employee: users.name, leaveType: leaveRequests.leaveType, endDate: leaveRequests.endDate })
          .from(leaveRequests).innerJoin(users, eq(leaveRequests.userId, users.id))
          .where(and(leaveFilter, staffFilter)).orderBy(asc(leaveRequests.endDate)).limit(4)
      : [];

    const pendingFilter = isManager && !actor.isOrgAdmin
      ? and(eq(leaveRequests.approverId, userId), eq(leaveRequests.status, "pending_manager"), ne(leaveRequests.userId, userId))
      : and(eq(leaveRequests.orgId, orgId), eq(leaveRequests.status, "pending_hr"), eq(leaveRequests.hrVerified, false));
    const canSeeQueue = canReviewLeave && (isManager || actor.isOrgAdmin || actor.role === "hr");
    const [pendingRow] = canSeeQueue
      ? await db.select({ value: sql<number>`count(*)::int` }).from(leaveRequests).where(pendingFilter)
      : [{ value: 0 }];
    const pendingLeaves = canSeeQueue
      ? await db.select({ id: leaveRequests.id, employee: users.name, leaveType: leaveRequests.leaveType, startDate: leaveRequests.startDate })
          .from(leaveRequests).innerJoin(users, eq(leaveRequests.userId, users.id))
          .where(and(pendingFilter, eq(users.orgId, orgId)))
          .orderBy(asc(leaveRequests.appliedOn)).limit(4)
      : [];
    const [regularizationRow] = canReviewAttendance
      ? await db.select({ value: sql<number>`count(*)::int` }).from(attendanceRegularizations)
          .where(and(eq(attendanceRegularizations.orgId, orgId), eq(attendanceRegularizations.status, "pending")))
      : [{ value: 0 }];
    const holidays = canSeeOrganization || isManager
      ? await db.select({ name: publicHolidays.name, date: publicHolidays.date }).from(publicHolidays)
          .where(and(eq(publicHolidays.orgId, orgId), gte(publicHolidays.date, today)))
          .orderBy(asc(publicHolidays.date)).limit(3)
      : [];
    return {
      date: today,
      audience: isManager ? "manager" : actor.role,
      snapshot: {
        employees: canSeeOrganization || isManager ? headcountRow.value : null,
        checkedIn: canSeeOrganization || isManager ? presenceRow.value : null,
        onLeave: canSeeOrganization || isManager ? awayRow.value : null,
      },
      pending: { leaves: pendingRow.value, attendanceCorrections: regularizationRow.value },
      pendingLeaves, peopleOut, holidays,
    };
  });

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
