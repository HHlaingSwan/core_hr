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
    const [[actor], effective] = await Promise.all([
      db.select({ orgId: users.orgId, role: users.role, isOrgAdmin: users.isOrgAdmin })
        .from(users).where(eq(users.id, userId)).limit(1),
      getUserEffectivePermissions(userId, request),
    ]);
    if (!actor?.orgId) return reply.status(403).send({ message: "Organization access required" });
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
    const leaveFilter = and(eq(leaveRequests.orgId, orgId), lte(leaveRequests.startDate, today),
      gte(leaveRequests.endDate, today), inArray(leaveRequests.status, ["approved", "pending_hr", "sent_payroll", "processing", "completed"]));
    const pendingFilter = isManager && !actor.isOrgAdmin
      ? and(eq(leaveRequests.approverId, userId), eq(leaveRequests.status, "pending_manager"), ne(leaveRequests.userId, userId))
      : and(eq(leaveRequests.orgId, orgId), eq(leaveRequests.status, "pending_hr"), eq(leaveRequests.hrVerified, false));
    const canSeeQueue = canReviewLeave && (isManager || actor.isOrgAdmin || actor.role === "hr");
    const canSeeTeamStats = canSeeOrganization || isManager;

    const dateList: string[] = [];
    if (canSeeTeamStats) {
      const baseDate = new Date(`${today}T00:00:00Z`);
      for (let i = 13; i >= 0; i--) {
        const d = new Date(baseDate);
        d.setUTCDate(baseDate.getUTCDate() - i);
        dateList.push(d.toISOString().slice(0, 10));
      }
    }
    const startDate14 = dateList[0] ?? today;

    const [
      [headcountRow],
      [presenceRow],
      [awayRow],
      peopleOut,
      [pendingRow],
      pendingLeaves,
      [regularizationRow],
      holidays,
      dailyAttendanceRows,
      rangeLeaves,
      deptRows,
    ] = await Promise.all([
      canSeeTeamStats
        ? db.select({ value: sql<number>`count(*)::int` }).from(users).where(staffFilter)
        : Promise.resolve([{ value: 0 }]),
      canSeeTeamStats
        ? db.select({ value: sql<number>`count(distinct ${attendanceRecords.userId})::int` })
            .from(attendanceRecords).innerJoin(users, eq(attendanceRecords.userId, users.id))
            .where(and(staffFilter, eq(attendanceRecords.date, today), sql`${attendanceRecords.clockInTime} is not null`))
        : Promise.resolve([{ value: 0 }]),
      canSeeTeamStats
        ? db.select({ value: sql<number>`count(distinct ${leaveRequests.userId})::int` })
            .from(leaveRequests).innerJoin(users, eq(leaveRequests.userId, users.id))
            .where(and(leaveFilter, staffFilter))
        : Promise.resolve([{ value: 0 }]),
      canSeeTeamStats
        ? db.select({ id: leaveRequests.id, employee: users.name, leaveType: leaveRequests.leaveType, endDate: leaveRequests.endDate })
            .from(leaveRequests).innerJoin(users, eq(leaveRequests.userId, users.id))
            .where(and(leaveFilter, staffFilter)).orderBy(asc(leaveRequests.endDate)).limit(4)
        : Promise.resolve([]),
      canSeeQueue
        ? db.select({ value: sql<number>`count(*)::int` }).from(leaveRequests).where(pendingFilter)
        : Promise.resolve([{ value: 0 }]),
      canSeeQueue
        ? db.select({ id: leaveRequests.id, employee: users.name, leaveType: leaveRequests.leaveType, startDate: leaveRequests.startDate })
            .from(leaveRequests).innerJoin(users, eq(leaveRequests.userId, users.id))
            .where(and(pendingFilter, eq(users.orgId, orgId)))
            .orderBy(asc(leaveRequests.appliedOn)).limit(4)
        : Promise.resolve([]),
      canReviewAttendance
        ? db.select({ value: sql<number>`count(*)::int` }).from(attendanceRegularizations)
            .where(and(eq(attendanceRegularizations.orgId, orgId), eq(attendanceRegularizations.status, "pending")))
        : Promise.resolve([{ value: 0 }]),
      canSeeTeamStats
        ? db.select({ name: publicHolidays.name, date: publicHolidays.date }).from(publicHolidays)
            .where(and(eq(publicHolidays.orgId, orgId), gte(publicHolidays.date, today)))
            .orderBy(asc(publicHolidays.date)).limit(3)
        : Promise.resolve([]),
      canSeeTeamStats
        ? db
            .select({
              date: attendanceRecords.date,
              present: sql<number>`count(distinct case when ${attendanceRecords.clockInTime} is not null then ${attendanceRecords.userId} end)::int`,
              late: sql<number>`count(distinct case when ${attendanceRecords.lateMinutes} > 0 then ${attendanceRecords.userId} end)::int`,
            })
            .from(attendanceRecords)
            .innerJoin(users, eq(attendanceRecords.userId, users.id))
            .where(
              and(
                staffFilter,
                gte(attendanceRecords.date, startDate14),
                lte(attendanceRecords.date, today),
              ),
            )
            .groupBy(attendanceRecords.date)
        : Promise.resolve([]),
      canSeeTeamStats
        ? db
            .select({
              userId: leaveRequests.userId,
              startDate: leaveRequests.startDate,
              endDate: leaveRequests.endDate,
            })
            .from(leaveRequests)
            .innerJoin(users, eq(leaveRequests.userId, users.id))
            .where(
              and(
                staffFilter,
                eq(leaveRequests.orgId, orgId),
                lte(leaveRequests.startDate, today),
                gte(leaveRequests.endDate, startDate14),
                inArray(leaveRequests.status, ["approved", "pending_hr", "sent_payroll", "processing", "completed"]),
              ),
            )
        : Promise.resolve([]),
      canSeeTeamStats
        ? db
            .select({
              department: sql<string>`coalesce(nullif(trim(${users.departmentName}), ''), 'General')`,
              total: sql<number>`count(distinct ${users.id})::int`,
              present: sql<number>`count(distinct case when ${attendanceRecords.date} = ${today} and ${attendanceRecords.clockInTime} is not null then ${attendanceRecords.userId} end)::int`,
            })
            .from(users)
            .leftJoin(
              attendanceRecords,
              and(eq(attendanceRecords.userId, users.id), eq(attendanceRecords.date, today)),
            )
            .where(staffFilter)
            .groupBy(sql`coalesce(nullif(trim(${users.departmentName}), ''), 'General')`)
            .orderBy(sql`count(distinct ${users.id}) desc`)
            .limit(8)
        : Promise.resolve([]),
    ]);

    let attendanceTrend: Array<{ date: string; present: number; late: number; onLeave: number }> = [];
    let departmentPresence: Array<{ department: string; total: number; present: number }> = [];

    if (canSeeTeamStats) {

      const attByDate = new Map(dailyAttendanceRows.map((r) => [r.date, r]));
      const leaveUsersByDate = new Map<string, Set<string>>();
      for (const lv of rangeLeaves) {
        for (const d of dateList) {
          if (d >= lv.startDate && d <= lv.endDate) {
            if (!leaveUsersByDate.has(d)) leaveUsersByDate.set(d, new Set());
            leaveUsersByDate.get(d)!.add(lv.userId);
          }
        }
      }

      attendanceTrend = dateList.map((d) => {
        const rec = attByDate.get(d);
        return {
          date: d,
          present: rec?.present ?? 0,
          late: rec?.late ?? 0,
          onLeave: leaveUsersByDate.get(d)?.size ?? 0,
        };
      });
      departmentPresence = deptRows;
    }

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
      attendanceTrend,
      departmentPresence,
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
