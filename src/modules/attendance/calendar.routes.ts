import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  attendanceRecords,
  officeLocations,
} from "../../db/schema/attendance.js";
import { announcements } from "../../db/schema/announcements.js";
import { leaveRequests, publicHolidays } from "../../db/schema/leaves.js";
import { users } from "../../db/schema/users.js";
import {
  getUserEffectivePermissions,
  hasAnyEffectivePermission,
} from "../../middleware/auth.js";
import {
  formatTimeString,
  getEffectiveShiftForUser,
  getNowInTimezone,
} from "./attendance.helpers.js";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function addUtcDays(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function resolveMonthDayInYear(
  yearNum: number,
  monthNum: number,
  dayNum: number,
): string {
  const maxDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
  const clampedDay = Math.min(dayNum, maxDay);
  return `${yearNum}-${pad2(monthNum)}-${pad2(clampedDay)}`;
}

export const calendarRoutes: FastifyPluginAsync = async (
  app: FastifyInstance,
) => {
  app.get<{
    Querystring: {
      month?: string;
      scope?: "team" | "mine";
    };
  }>("/calendar", async (request, reply) => {
    const orgId = request.user.orgId;
    const callerId = request.user.userId;

    if (!orgId) {
      return reply
        .status(400)
        .send({ message: "Organization ID is required" });
    }

    const nowLocal = getNowInTimezone();
    const defaultMonth = nowLocal.date.slice(0, 7);
    const month =
      request.query?.month && /^\d{4}-\d{2}$/.test(request.query.month)
        ? request.query.month
        : defaultMonth;
    const scope: "team" | "mine" =
      request.query?.scope === "mine" ? "mine" : "team";

    const [yearNum, monthNum] = month.split("-").map(Number);
    const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
    const monthStart = `${month}-01`;
    const monthEnd = `${month}-${pad2(lastDay)}`;

    // Pad ±7 days so leading/trailing days visible in the 7-column month grid have full data
    const gridStart = addUtcDays(monthStart, -7);
    const gridEnd = addUtcDays(monthEnd, 7);

    const effective = await getUserEffectivePermissions(callerId, request);
    const hasOrgWideScope = hasAnyEffectivePermission(effective, [
      "employees:view_all",
      "employees:manage",
      "leaves:override",
      "attendance:manage",
    ]);
    const isManager = hasAnyEffectivePermission(effective, [
      "leaves:approve",
      "attendance:approve",
      "employees:view_team",
    ]);
    const canViewTeamAttendance =
      hasOrgWideScope ||
      isManager ||
      hasAnyEffectivePermission(effective, ["attendance:view"]);

    const [
      effectiveShift,
      holidayRows,
      leaveRows,
      attendanceRows,
      orgUsers,
      announcementRows,
    ] = await Promise.all([
      getEffectiveShiftForUser(orgId, callerId, monthStart),
      db
        .select({
          id: publicHolidays.id,
          name: publicHolidays.name,
          date: publicHolidays.date,
          isSubstitute: publicHolidays.isSubstitute,
          branchId: publicHolidays.branchId,
          branchName: officeLocations.name,
        })
        .from(publicHolidays)
        .leftJoin(
          officeLocations,
          eq(publicHolidays.branchId, officeLocations.id),
        )
        .where(
          and(
            eq(publicHolidays.orgId, orgId),
            gte(publicHolidays.date, gridStart),
            lte(publicHolidays.date, gridEnd),
          ),
        )
        .orderBy(asc(publicHolidays.date)),
      db
        .select({
          id: leaveRequests.id,
          code: leaveRequests.code,
          employeeId: leaveRequests.userId,
          employeeName: users.name,
          departmentName: users.departmentName,
          avatarUrl: users.avatarUrl,
          managerId: users.managerId,
          approverId: leaveRequests.approverId,
          leaveType: leaveRequests.leaveType,
          startDate: leaveRequests.startDate,
          endDate: leaveRequests.endDate,
          isHalfDay: leaveRequests.isHalfDay,
          halfDayPeriod: leaveRequests.halfDayPeriod,
          daysCount: leaveRequests.daysCount,
          status: leaveRequests.status,
          reason: leaveRequests.reason,
        })
        .from(leaveRequests)
        .innerJoin(users, eq(leaveRequests.userId, users.id))
        .where(
          and(
            eq(leaveRequests.orgId, orgId),
            lte(leaveRequests.startDate, gridEnd),
            gte(leaveRequests.endDate, gridStart),
            scope === "mine" ? eq(leaveRequests.userId, callerId) : undefined,
          ),
        )
        .orderBy(asc(leaveRequests.startDate)),
      db
        .select({
          id: attendanceRecords.id,
          userId: attendanceRecords.userId,
          employeeName: users.name,
          departmentName: users.departmentName,
          managerId: users.managerId,
          date: attendanceRecords.date,
          status: attendanceRecords.status,
          approvalStatus: attendanceRecords.approvalStatus,
          clockInTime: attendanceRecords.clockInTime,
          clockOutTime: attendanceRecords.clockOutTime,
          workMinutes: attendanceRecords.workMinutes,
          lateMinutes: attendanceRecords.lateMinutes,
          locationName: attendanceRecords.locationName,
        })
        .from(attendanceRecords)
        .innerJoin(users, eq(attendanceRecords.userId, users.id))
        .where(
          and(
            eq(attendanceRecords.orgId, orgId),
            gte(attendanceRecords.date, gridStart),
            lte(attendanceRecords.date, gridEnd),
            scope === "mine"
              ? eq(attendanceRecords.userId, callerId)
              : undefined,
          ),
        )
        .orderBy(asc(attendanceRecords.date)),
      db
        .select({
          id: users.id,
          name: users.name,
          departmentName: users.departmentName,
          designation: users.designation,
          avatarUrl: users.avatarUrl,
          managerId: users.managerId,
          startDate: users.startDate,
          probationEndDate: users.probationEndDate,
          dateOfBirth: users.dateOfBirth,
        })
        .from(users)
        .where(
          and(
            eq(users.orgId, orgId),
            eq(users.active, true),
            eq(users.isOrgAdmin, false),
            scope === "mine" ? eq(users.id, callerId) : undefined,
          ),
        ),
      db
        .select({
          id: announcements.id,
          directiveNo: announcements.directiveNo,
          authorityGroup: announcements.authorityGroup,
          title: announcements.title,
          summary: announcements.summary,
          date: announcements.date,
          issuer: announcements.issuer,
          priority: announcements.priority,
          publishedAt: announcements.publishedAt,
          createdAt: announcements.createdAt,
        })
        .from(announcements)
        .where(
          and(
            eq(announcements.orgId, orgId),
            eq(announcements.status, "Published"),
          ),
        )
        .orderBy(desc(announcements.createdAt))
        .limit(80),
    ]);

    // 1. Filter & redact Leave Requests by visibility rules
    const approvedSet = new Set([
      "approved",
      "sent_payroll",
      "processing",
      "completed",
    ]);
    const leaves = leaveRows
      .filter((row) => {
        const st = (row.status || "").toLowerCase();
        if (st === "draft" || st === "cancelled") return false;
        const isSelf = row.employeeId === callerId;
        const canInspectPrivate =
          isSelf ||
          hasOrgWideScope ||
          row.managerId === callerId ||
          row.approverId === callerId;
        if (scope === "mine") return isSelf;
        // Team calendar: approved leaves visible org-wide; pending/rejected only to self/manager/HR
        if (approvedSet.has(st)) return true;
        return canInspectPrivate;
      })
      .map((row) => {
        const isSelf = row.employeeId === callerId;
        const canInspectReason =
          isSelf ||
          hasOrgWideScope ||
          row.managerId === callerId ||
          row.approverId === callerId;
        return {
          id: row.id,
          code: row.code,
          employeeId: row.employeeId,
          employeeName: row.employeeName,
          departmentName: row.departmentName || "General",
          avatarUrl: row.avatarUrl || null,
          leaveType: (row.leaveType || "casual").toLowerCase(),
          startDate: row.startDate,
          endDate: row.endDate,
          isHalfDay: row.isHalfDay,
          halfDayPeriod: row.halfDayPeriod || null,
          daysCount: Number(row.daysCount || 0),
          status: row.status,
          reason: canInspectReason ? row.reason : null,
        };
      });

    // 2. Attendance items + daily team summary counts
    const dailyCounts: Record<
      string,
      { present: number; late: number; remote: number }
    > = {};

    const attendance = attendanceRows
      .filter((rec) => {
        const st = (rec.status || "").toLowerCase();
        if (canViewTeamAttendance && scope === "team") {
          const allowedCountScope =
            hasOrgWideScope ||
            rec.userId === callerId ||
            rec.managerId === callerId;
          if (allowedCountScope) {
            const bucket = (dailyCounts[rec.date] ??= {
              present: 0,
              late: 0,
              remote: 0,
            });
            if (st === "remote") bucket.remote += 1;
            else if (st === "late" || st === "half_day") bucket.late += 1;
            else if (st === "present" || rec.clockInTime) bucket.present += 1;
          }
        }

        if (scope === "mine") return rec.userId === callerId;
        // In Team mode, surface individual records for self + outsite/remote duty (avoid flooding 500 daily punches into grid cells)
        if (rec.userId === callerId) return true;
        if (st !== "remote") return false;
        return (
          hasOrgWideScope ||
          (isManager && rec.managerId === callerId) ||
          canViewTeamAttendance
        );
      })
      .map((rec) => ({
        id: rec.id,
        userId: rec.userId,
        employeeName: rec.employeeName,
        departmentName: rec.departmentName || "General",
        date: rec.date,
        status: (rec.status || "present").toLowerCase(),
        approvalStatus: rec.approvalStatus || null,
        clockInTime: formatTimeString(rec.clockInTime) || null,
        clockOutTime: formatTimeString(rec.clockOutTime) || null,
        workHours: Number(((rec.workMinutes || 0) / 60).toFixed(1)),
        lateMinutes: rec.lateMinutes || 0,
        locationName: rec.locationName || null,
        isSelf: rec.userId === callerId,
      }));

    // 3. People Milestones (Joiners, Work Anniversaries, Birthdays without birth year, RBAC-gated Probation Ends)
    const milestones: Array<{
      id: string;
      userId: string;
      employeeName: string;
      departmentName: string;
      designation: string;
      avatarUrl: string | null;
      date: string;
      kind: "birthday" | "anniversary" | "joiner" | "probation_end";
      years?: number;
    }> = [];

    for (const emp of orgUsers) {
      const dept = emp.departmentName || "General";
      const desig = emp.designation || "Staff";

      if (emp.startDate && /^\d{4}-\d{2}-\d{2}$/.test(emp.startDate)) {
        if (emp.startDate >= gridStart && emp.startDate <= gridEnd) {
          milestones.push({
            id: `joiner-${emp.id}-${emp.startDate}`,
            userId: emp.id,
            employeeName: emp.name,
            departmentName: dept,
            designation: desig,
            avatarUrl: emp.avatarUrl || null,
            date: emp.startDate,
            kind: "joiner",
          });
        } else {
          const [sYear, sMonth, sDay] = emp.startDate.split("-").map(Number);
          if (sMonth === monthNum && yearNum > sYear) {
            const annivDate = resolveMonthDayInYear(yearNum, sMonth, sDay);
            milestones.push({
              id: `anniv-${emp.id}-${annivDate}`,
              userId: emp.id,
              employeeName: emp.name,
              departmentName: dept,
              designation: desig,
              avatarUrl: emp.avatarUrl || null,
              date: annivDate,
              kind: "anniversary",
              years: yearNum - sYear,
            });
          }
        }
      }

      if (emp.dateOfBirth && /^\d{4}-\d{2}-\d{2}$/.test(emp.dateOfBirth)) {
        const [, bMonth, bDay] = emp.dateOfBirth.split("-").map(Number);
        if (bMonth === monthNum) {
          const bdayDate = resolveMonthDayInYear(yearNum, bMonth, bDay);
          milestones.push({
            id: `bday-${emp.id}-${bdayDate}`,
            userId: emp.id,
            employeeName: emp.name,
            departmentName: dept,
            designation: desig,
            avatarUrl: emp.avatarUrl || null,
            date: bdayDate,
            kind: "birthday",
          });
        }
      }

      if (
        emp.probationEndDate &&
        emp.probationEndDate >= gridStart &&
        emp.probationEndDate <= gridEnd
      ) {
        const canSeeProbation =
          emp.id === callerId ||
          hasOrgWideScope ||
          (isManager && emp.managerId === callerId);
        if (canSeeProbation) {
          milestones.push({
            id: `prob-${emp.id}-${emp.probationEndDate}`,
            userId: emp.id,
            employeeName: emp.name,
            departmentName: dept,
            designation: desig,
            avatarUrl: emp.avatarUrl || null,
            date: emp.probationEndDate,
            kind: "probation_end",
          });
        }
      }
    }

    milestones.sort((a, b) => a.date.localeCompare(b.date));

    // 4. Published Announcements mapped to ISO date within [gridStart, gridEnd]
    const notices = announcementRows
      .map((a) => {
        let isoDate = "";
        if (a.date && /^\d{4}-\d{2}-\d{2}/.test(a.date)) {
          isoDate = a.date.slice(0, 10);
        } else {
          const ts = a.publishedAt ?? a.createdAt;
          isoDate = ts ? new Date(ts).toISOString().slice(0, 10) : "";
        }
        return {
          id: a.id,
          directiveNo: a.directiveNo,
          authorityGroup: a.authorityGroup,
          title: a.title,
          summary: a.summary,
          issuer: a.issuer,
          priority: a.priority,
          date: isoDate,
        };
      })
      .filter((n) => n.date >= gridStart && n.date <= gridEnd)
      .sort((a, b) => a.date.localeCompare(b.date));

    return reply.send({
      month,
      scope,
      shift: {
        startTime: formatTimeString(effectiveShift.startTime) || "09:00 AM",
        endTime: formatTimeString(effectiveShift.endTime) || "05:00 PM",
        rawStartTime: effectiveShift.startTime,
        rawEndTime: effectiveShift.endTime,
        gracePeriodMinutes: effectiveShift.gracePeriodMinutes,
        workingDays: effectiveShift.workingDays,
      },
      holidays: holidayRows.map((h) => ({
        id: h.id,
        name: h.name,
        date: h.date,
        isSubstitute: h.isSubstitute,
        branchId: h.branchId || null,
        branchName: h.branchName || null,
      })),
      leaves,
      attendance,
      dailyCounts,
      milestones,
      announcements: notices,
    });
  });
};
