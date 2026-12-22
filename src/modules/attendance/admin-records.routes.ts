import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, asc, gte, lte, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  attendanceRecords,
  attendancePunches,
  attendanceAuditLogs,
} from "../../db/schema/attendance.js";
import { users } from "../../db/schema/users.js";
import { leaveRequests, publicHolidays } from "../../db/schema/leaves.js";
import {
  authenticate,
  authorizeRoleOrPermission,
  getUserEffectivePermissions,
  hasAnyEffectivePermission,
} from "../../middleware/auth.js";
import { config } from "../../config/index.js";
import {
  type EffectiveShiftConfig,
  getEffectiveShiftForUser,
  getNowInTimezone,
  formatTimeString,
} from "./attendance.helpers.js";

export const adminRecordsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // 12. Daily Attendance Logs & Real-time Counts (HR / Admin / Manager)
  app.get<{ Querystring: { date?: string; limit?: number; offset?: number; status?: string; search?: string } }>(
    "/daily-logs",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "finance", "c_level"], ["attendance:view"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const targetDate = request.query.date || new Date().toISOString().split("T")[0];
      const limit = Math.min(Math.max(1, Number(request.query.limit) || 10), 50);
      const offset = Math.max(0, Number(request.query.offset) || 0);
      const statusFilter = (request.query.status || "").trim().toLowerCase();
      const searchFilter = (request.query.search || "").trim().toLowerCase();

      const [activeEmployees, dayRecords, approvedLeaves] = await Promise.all([
        db
          .select({
            id: users.id,
            name: users.name,
            employeeCode: users.employeeCode,
            departmentName: users.departmentName,
            designation: users.designation,
          })
          .from(users)
          .where(and(eq(users.orgId, orgId), eq(users.active, true), eq(users.isOrgAdmin, false))),
        db
          .select()
          .from(attendanceRecords)
          .where(and(eq(attendanceRecords.orgId, orgId), eq(attendanceRecords.date, targetDate))),
        db
          .select({ userId: leaveRequests.userId })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.orgId, orgId),
              eq(leaveRequests.status, "approved"),
              lte(leaveRequests.startDate, targetDate),
              gte(leaveRequests.endDate, targetDate),
            ),
          ),
      ]);

      const recordMap = new Map(dayRecords.map((r) => [r.userId, r]));
      const leaveSet = new Set(approvedLeaves.map((l) => l.userId));

      let present = 0;
      let late = 0;
      let outsite = 0;
      let onLeave = 0;
      let absent = 0;

      const logs = activeEmployees.map((emp) => {
        const rec = recordMap.get(emp.id);
        let effectiveStatus = "absent";
        if (rec) {
          const rawStatus = (rec.status || "").trim().toLowerCase();
          const normalizedStatus =
            rawStatus === "halfday"
              ? "half_day"
              : rawStatus === "onleave"
                ? "on_leave"
                : rawStatus;

          if (normalizedStatus === "remote") {
            effectiveStatus = "remote";
            outsite++;
          } else if (
            normalizedStatus === "late" ||
            normalizedStatus === "half_day" ||
            normalizedStatus === "undertime"
          ) {
            effectiveStatus = normalizedStatus;
            late++;
          } else if (normalizedStatus === "on_leave") {
            effectiveStatus = "on_leave";
            onLeave++;
          } else if (normalizedStatus === "absent") {
            if (!rec.isRegularized && leaveSet.has(emp.id)) {
              effectiveStatus = "on_leave";
              onLeave++;
            } else {
              effectiveStatus = "absent";
              absent++;
            }
          } else if (normalizedStatus === "present" || rec.clockInTime) {
            effectiveStatus = "present";
            present++;
          } else if (leaveSet.has(emp.id)) {
            effectiveStatus = "on_leave";
            onLeave++;
          } else {
            effectiveStatus = "absent";
            absent++;
          }
        } else if (leaveSet.has(emp.id)) {
          effectiveStatus = "on_leave";
          onLeave++;
        } else {
          absent++;
        }

        return {
          userId: emp.id,
          employeeCode: emp.employeeCode,
          employeeName: emp.name,
          departmentName: emp.departmentName || "General",
          designation: emp.designation || "Staff",
          recordId: rec?.id || null,
          date: targetDate,
          status: effectiveStatus,
          approvalStatus: rec?.approvalStatus || null,
          clockInTime: formatTimeString(rec?.clockInTime) || null,
          clockOutTime: formatTimeString(rec?.clockOutTime) || null,
          rawClockIn: rec?.clockInTime || null,
          rawClockOut: rec?.clockOutTime || null,
          workHours: rec ? Number(((rec.workMinutes || 0) / 60).toFixed(1)) : 0,
          lateMinutes: rec?.lateMinutes || 0,
          latitude: rec?.latitude ? parseFloat(rec.latitude) : null,
          longitude: rec?.longitude ? parseFloat(rec.longitude) : null,
          locationName: rec?.locationName || null,
          source: rec?.source || null,
          isRegularized: rec?.isRegularized || false,
          regularizeReason: rec?.regularizeReason || null,
          note: rec?.note || null,
        };
      });

      const filteredLogs = logs.filter((log) => {
        if (statusFilter && statusFilter !== "all") {
          if (statusFilter === "late") {
            if (log.status !== "late" && log.status !== "half_day") return false;
          } else if (log.status !== statusFilter) {
            return false;
          }
        }
        if (searchFilter) {
          const haystack = `${log.employeeName || ""} ${log.employeeCode || ""} ${log.departmentName || ""} ${log.locationName || ""}`.toLowerCase();
          if (!haystack.includes(searchFilter)) return false;
        }
        return true;
      });
      const total = filteredLogs.length;
      const pagedLogs = filteredLogs.slice(offset, offset + limit);

      return reply.send({
        date: targetDate,
        counts: {
          total: activeEmployees.length,
          present,
          late,
          outsite,
          onLeave,
          absent,
        },
        pagination: {
          limit,
          offset,
          total,
          hasMore: offset + pagedLogs.length < total,
        },
        logs: pagedLogs,
      });
    },
  );

  type ManualAttendanceStatus = "present" | "late" | "half_day" | "remote" | "absent" | "on_leave";

  const normalizeManualTime = (t?: string) => {
    if (!t) return null;
    const trimmed = t.trim();
    if (!trimmed) return null;
    return trimmed.length === 5 ? `${trimmed}:00` : trimmed;
  };

  const resolveStatusFromClockIn = (
    clockInTime: string,
    shift: EffectiveShiftConfig,
  ): "present" | "late" | "half_day" => {
    const [startH, startM] = shift.startTime.split(":").map(Number);
    const startTotalMinutes = (startH || 9) * 60 + (startM || 0);
    const [inH, inM] = clockInTime.split(":").map(Number);
    if (!Number.isFinite(inH) || !Number.isFinite(inM)) return "present";
    const diffMinutes = Math.max(0, inH * 60 + inM - startTotalMinutes);
    if (diffMinutes > shift.halfDayThresholdMinutes) return "half_day";
    if (diffMinutes > shift.gracePeriodMinutes) return "late";
    return "present";
  };

  async function upsertManualAttendanceRecord(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    params: {
      orgId?: string | null;
      callerId: string;
      targetUser: { id: string; name: string };
      date: string;
      clockInTime?: string;
      clockOutTime?: string;
      status?: ManualAttendanceStatus;
      reason: string;
    },
  ) {
    const computeWorkMinutes = (inTime: string | null, outTime: string | null): number => {
      if (!inTime || !outTime) return 0;
      const [inH, inM] = inTime.split(":").map(Number);
      const [outH, outM] = outTime.split(":").map(Number);
      if (
        Number.isFinite(inH) &&
        Number.isFinite(inM) &&
        Number.isFinite(outH) &&
        Number.isFinite(outM)
      ) {
        return Math.max(0, (outH * 60 + outM) - (inH * 60 + inM));
      }
      return 0;
    };

    const clockIn = normalizeManualTime(params.clockInTime);
    const clockOut = normalizeManualTime(params.clockOutTime);

    let computedStatus: ManualAttendanceStatus | undefined = params.status;
    if (!computedStatus && clockIn) {
      const effectiveShift = await getEffectiveShiftForUser(
        params.orgId || undefined,
        params.targetUser.id,
        params.date,
      );
      computedStatus = resolveStatusFromClockIn(clockIn, effectiveShift);
    }

    const [existing] = await tx
      .select()
      .from(attendanceRecords)
      .where(and(eq(attendanceRecords.userId, params.targetUser.id), eq(attendanceRecords.date, params.date)))
      .limit(1);

    let record;
    if (existing) {
      const finalClockIn = clockIn ?? existing.clockInTime;
      const finalClockOut = clockOut ?? existing.clockOutTime;
      const workMinutes =
        finalClockIn && finalClockOut
          ? computeWorkMinutes(finalClockIn, finalClockOut)
          : existing.workMinutes;
      const [updated] = await tx
        .update(attendanceRecords)
        .set({
          clockInTime: finalClockIn,
          clockOutTime: finalClockOut,
          status: computedStatus ?? existing.status,
          workMinutes,
          source: "manual",
          isRegularized: true,
          regularizedBy: params.callerId,
          regularizeReason: params.reason,
          updatedAt: new Date(),
        })
        .where(eq(attendanceRecords.id, existing.id))
        .returning();
      record = updated;
    } else {
      const workMinutes = computeWorkMinutes(clockIn, clockOut);
      const [created] = await tx
        .insert(attendanceRecords)
        .values({
          orgId: params.orgId || null,
          userId: params.targetUser.id,
          date: params.date,
          clockInTime: clockIn,
          clockOutTime: clockOut,
          status: computedStatus || "present",
          workMinutes,
          locationName: "HR Manual Override",
          source: "manual",
          approvalStatus: "approved",
          isRegularized: true,
          regularizedBy: params.callerId,
          regularizeReason: params.reason,
        })
        .returning();
      record = created;
    }

    await tx.insert(attendanceAuditLogs).values({
      orgId: params.orgId || null,
      actorId: params.callerId,
      targetUserId: params.targetUser.id,
      action: "MANUAL_ATTENDANCE_OVERRIDE",
      severity: "warning",
      comment: `HR manual override for ${params.targetUser.name} (${params.date}): ${params.reason}`,
      metadata: JSON.stringify({
        date: params.date,
        clockInTime: clockIn,
        clockOutTime: clockOut,
        status: computedStatus || record.status,
      }),
    });

    return record;
  }

  // 12b. Employee Full-Month Attendance History (Admin / HR / Manager / Self)
  app.get<{
    Params: { userId: string };
    Querystring: { month?: string };
  }>(
    "/employee/:userId",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const { userId } = request.params;
      const callerId = request.user.userId;
      const hasOrgScope = hasAnyEffectivePermission(await getUserEffectivePermissions(callerId), ["employees:view_all", "employees:manage", "attendance:manage"]);
      const orgId = request.user.orgId;

      const [targetUser] = await db
        .select({ id: users.id, managerId: users.managerId })
        .from(users)
        .where(and(eq(users.id, userId), orgId ? eq(users.orgId, orgId) : undefined))
        .limit(1);

      if (!targetUser) {
        return reply.status(404).send({ message: "Employee not found" });
      }

      const isSelf = callerId === userId;
      const effective = await getUserEffectivePermissions(callerId);
      const isPrivileged = hasAnyEffectivePermission(effective, ["employees:view_all", "employees:manage", "attendance:manage"]);
      const isDirectManager = hasAnyEffectivePermission(effective, ["employees:view_team", "attendance:approve"]) && targetUser.managerId === callerId;
      if (!isSelf && !isPrivileged && !isDirectManager) {
        return reply.status(403).send({ message: "Access denied for this employee's attendance" });
      }

      const now = new Date();
      const defaultMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
      const month = request.query?.month && /^\d{4}-\d{2}$/.test(request.query.month) ? request.query.month : defaultMonth;
      const [yearNum, monthNum] = month.split("-").map(Number);
      const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
      const startDate = `${month}-01`;
      const endDate = `${month}-${String(lastDay).padStart(2, "0")}`;

      const rows = await db
        .select()
        .from(attendanceRecords)
        .where(
          and(
            eq(attendanceRecords.userId, userId),
            gte(attendanceRecords.date, startDate),
            lte(attendanceRecords.date, endDate),
          ),
        )
        .orderBy(asc(attendanceRecords.date));

return reply.send({
        userId,
        month,
        records: rows.map((r) => ({
          id: r.id,
          userId: r.userId,
          date: r.date,
          status: r.status,
          clockInTime: formatTimeString(r.clockInTime) || null,
          clockOutTime: formatTimeString(r.clockOutTime) || null,
          rawClockIn: r.clockInTime,
          rawClockOut: r.clockOutTime,
          workMinutes: r.workMinutes,
          locationName: r.locationName,
          note: r.note,
          regularizeReason: r.regularizeReason,
          isRegularized: r.isRegularized,
          source: r.source,
        })),
      });
    },
  );

  // 13. HR Manual Override (Add / Edit attendance log with mandatory reason & audit trail)
  app.post<{
    Body: {
      userId: string;
      date: string;
      clockInTime?: string;
      clockOutTime?: string;
      status?: ManualAttendanceStatus;
      reason: string;
    };
  }>(
    "/manual-override",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["attendance:manage"])] },
    async (request, reply) => {
      const callerId = request.user.userId;
      const orgId = request.user.orgId;
      const body = request.body || {};

      if (!body.userId || !body.date || !body.reason?.trim()) {
        return reply.status(400).send({
          message: "userId, date, and a mandatory reason note are required",
        });
      }

      const [targetUser] = await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(and(eq(users.id, body.userId), orgId ? eq(users.orgId, orgId) : undefined))
        .limit(1);

      if (!targetUser) {
        return reply.status(404).send({ message: "Employee not found" });
      }

      const result = await db.transaction((tx) =>
        upsertManualAttendanceRecord(tx, {
          orgId,
          callerId,
          targetUser,
          date: body.date,
          clockInTime: body.clockInTime,
          clockOutTime: body.clockOutTime,
          status: body.status,
          reason: body.reason.trim(),
        }),
      );

return reply.send({
        message: `Attendance log updated for ${targetUser.name}`,
        record: result,
      });
    },
  );

  // 13b. Undo / Reset Attendance Day Back to Unset (Admin / HR Only)
  app.delete<{
    Body: {
      userId?: string;
      date?: string;
      reason?: string;
    };
  }>(
    "/manual-override",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["attendance:manage"])] },
    async (request, reply) => {
      const callerId = request.user.userId;
      const orgId = request.user.orgId;
      const body = request.body || {};

      if (!body.userId || !body.date || !body.reason?.trim()) {
        return reply.status(400).send({
          message: "userId, date, and a mandatory reason note are required",
        });
      }

      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
        return reply.status(400).send({
          message: "date must be in YYYY-MM-DD format",
        });
      }

      const [targetUser] = await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(and(eq(users.id, body.userId), orgId ? eq(users.orgId, orgId) : undefined))
        .limit(1);

      if (!targetUser) {
        return reply.status(404).send({ message: "Employee not found" });
      }

      const deletedRecord = await db.transaction(async (tx) => {
        const [deleted] = await tx
          .delete(attendanceRecords)
          .where(
            and(
              eq(attendanceRecords.userId, targetUser.id),
              eq(attendanceRecords.date, body.date!),
            ),
          )
          .returning({
            id: attendanceRecords.id,
            clockInTime: attendanceRecords.clockInTime,
            clockOutTime: attendanceRecords.clockOutTime,
            status: attendanceRecords.status,
          });

        // Also clear raw punches for that date in the app timezone
        await tx
          .delete(attendancePunches)
          .where(
            and(
              eq(attendancePunches.userId, targetUser.id),
              sql`(${attendancePunches.punchTime} AT TIME ZONE 'UTC' AT TIME ZONE ${config.appTimezone})::date = ${body.date!}::date`,
            ),
          );

        await tx.insert(attendanceAuditLogs).values({
          orgId: orgId || null,
          actorId: callerId,
          targetUserId: targetUser.id,
          action: "ATTENDANCE_RESET_UNSET",
          severity: "warning",
          comment: `HR reset attendance to unset for ${targetUser.name} (${body.date}): ${body.reason!.trim()}`,
          metadata: JSON.stringify({
            date: body.date,
            previousRecord: deleted ?? null,
          }),
        });

        return deleted ?? null;
      });

return reply.send({
        message: `Attendance reset to unset for ${targetUser.name} (${body.date})`,
        deleted: Boolean(deletedRecord),
      });
    },
  );

  // 14. Bulk Monthly Attendance Override / Excel Import (Atomic transaction)
  app.post<{
    Body: {
      entries: Array<{
        userId?: string;
        employeeCode?: string;
        date: string;
        clockInTime?: string;
        clockOutTime?: string;
        status?: ManualAttendanceStatus;
        reason?: string;
      }>;
      defaultReason?: string;
    };
  }>(
    "/bulk-override",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["attendance:manage"])] },
    async (request, reply) => {
      const callerId = request.user.userId;
      const orgId = request.user.orgId;
      const { entries = [], defaultReason } = request.body || {};

      if (!Array.isArray(entries) || entries.length === 0) {
        return reply.status(400).send({ message: "At least one attendance entry is required" });
      }

      const userIds = Array.from(new Set(entries.map((e) => e.userId).filter((v): v is string => Boolean(v))));
      const empCodes = Array.from(new Set(entries.map((e) => e.employeeCode?.trim()).filter((v): v is string => Boolean(v))));

      const matchedById = userIds.length
        ? await db
            .select({ id: users.id, name: users.name, employeeCode: users.employeeCode })
            .from(users)
            .where(and(inArray(users.id, userIds), orgId ? eq(users.orgId, orgId) : undefined))
        : [];
      const matchedByCode = empCodes.length
        ? await db
            .select({ id: users.id, name: users.name, employeeCode: users.employeeCode })
            .from(users)
            .where(and(inArray(users.employeeCode, empCodes), orgId ? eq(users.orgId, orgId) : undefined))
        : [];

      const userById = new Map(matchedById.map((u) => [u.id, u]));
      const userByCode = new Map(matchedByCode.map((u) => [u.employeeCode.toLowerCase(), u]));

      const errors: string[] = [];
      let updatedCount = 0;

      await db.transaction(async (tx) => {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const targetUser =
            (entry.userId ? userById.get(entry.userId) : undefined) ??
            (entry.employeeCode ? userByCode.get(entry.employeeCode.trim().toLowerCase()) : undefined);

          if (!targetUser) {
            errors.push(`Row ${i + 1}: Employee not found`);
            continue;
          }
          if (!entry.date || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) {
            errors.push(`Row ${i + 1}: Invalid date "${entry.date || ""}" (expected YYYY-MM-DD)`);
            continue;
          }

          await upsertManualAttendanceRecord(tx, {
            orgId,
            callerId,
            targetUser,
            date: entry.date,
            clockInTime: entry.clockInTime,
            clockOutTime: entry.clockOutTime,
            status: entry.status || "present",
            reason: entry.reason?.trim() || defaultReason?.trim() || "Monthly attendance import",
          });
          updatedCount += 1;
        }
      });

return reply.send({
        message: `Updated ${updatedCount} attendance record(s)`,
        updatedCount,
        skippedCount: errors.length,
        errors,
      });
    },
  );
};
