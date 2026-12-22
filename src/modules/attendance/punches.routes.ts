import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, desc, gte, lte, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  attendanceRecords,
  attendancePunches,
  officeLocations,
  attendanceAuditLogs,
} from "../../db/schema/attendance.js";
import { users } from "../../db/schema/users.js";
import { organizations } from "../../db/schema/organizations.js";
import {
  authorizeRoleOrPermission,
  getUserEffectivePermissions,
  hasAnyEffectivePermission,
} from "../../middleware/auth.js";
import { queueService } from "../../services/queue.service.js";
import { config } from "../../config/index.js";
import { findMatchingBranchByIp, normalizeIp } from "../../utils/ip-match.js";
import {
  getEffectiveShiftForUser,
  getOrgVerificationSettings,
  getNowInTimezone,
  evaluateCheckInTiming,
  getDistanceInMeters,
  formatTimeString,
} from "./attendance.helpers.js";

export const punchesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // 2. Attendance Summary (Optimized with Database SQL Aggregations)
  app.get("/summary", async (request, reply) => {
    const userId = request.user.userId;
    const now = new Date();
    const today = getNowInTimezone(now).date;
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth(); // 0-indexed; same calendar as today's ISO date

    const startOfMonth = new Date(Date.UTC(year, month, 1)).toISOString().split("T")[0];
    const endOfMonth = new Date(Date.UTC(year, month + 1, 0)).toISOString().split("T")[0];

    // Execute today's record, monthly stats, scheduled working days, and org verification settings in parallel
    const [[todayRecord], [stats], workingDays, verification] = await Promise.all([
      db
        .select()
        .from(attendanceRecords)
        .where(
          and(
            eq(attendanceRecords.userId, userId),
            eq(attendanceRecords.date, today),
          ),
        )
        .limit(1),
      db
        .select({
          presentCount: sql<number>`count(case when ${attendanceRecords.status} in ('present', 'remote') then 1 end)::int`,
          remoteCount: sql<number>`count(case when ${attendanceRecords.status} = 'remote' then 1 end)::int`,
          lateCount: sql<number>`count(case when ${attendanceRecords.status} = 'late' then 1 end)::int`,
          onLeaveCount: sql<number>`count(case when ${attendanceRecords.status} = 'on_leave' then 1 end)::int`,
          absentCount: sql<number>`count(case when ${attendanceRecords.status} = 'absent' then 1 end)::int`,
          totalMinutes: sql<number>`coalesce(sum(${attendanceRecords.workMinutes}), 0)::int`,
        })
        .from(attendanceRecords)
        .where(
          and(
            eq(attendanceRecords.userId, userId),
            gte(attendanceRecords.date, startOfMonth),
            lte(attendanceRecords.date, endOfMonth),
          ),
        ),
      db.execute<{ totalWorkingDays: number }>(sql`
        select count(*)::int as "totalWorkingDays"
        from generate_series(${startOfMonth}::date, ${endOfMonth}::date, interval '1 day') as days(work_day)
        left join lateral (
          select s.working_days
          from shift_assignments sa
          join shifts s on s.id = sa.shift_id
          where sa.user_id = ${userId}
            and s.org_id = ${request.user.orgId ?? null}
            and sa.effective_from <= days.work_day
            and (sa.effective_to is null or sa.effective_to >= days.work_day)
          order by sa.effective_from desc
          limit 1
        ) assigned_shift on true
        left join lateral (
          select s.working_days
          from shifts s
          where s.org_id = ${request.user.orgId ?? null} and s.is_default = true
          limit 1
        ) default_shift on true
        where lower(to_char(days.work_day, 'Dy')) = any(
          coalesce(assigned_shift.working_days, default_shift.working_days,
            array['mon', 'tue', 'wed', 'thu', 'fri']::text[])
        )
        and not exists (
          select 1 from public_holidays holiday
          join users employee on employee.id = ${userId}
          where holiday.date = days.work_day
            and holiday.org_id = employee.org_id
            and (holiday.branch_id is null or holiday.branch_id = employee.branch_id)
        )
      `),
      getOrgVerificationSettings(request.user.orgId),
    ]);

    let currentStatus: "NotCheckedIn" | "CheckedIn" | "CheckedOut" =
      "NotCheckedIn";
    if (todayRecord) {
      if (todayRecord.clockInTime && !todayRecord.clockOutTime) {
        currentStatus = "CheckedIn";
      } else if (todayRecord.clockInTime && todayRecord.clockOutTime) {
        currentStatus = "CheckedOut";
      }
    }

    const totalWorkHours = Number(((stats?.totalMinutes || 0) / 60).toFixed(1));
    return reply.send({
      totalWorkingDays: workingDays[0]?.totalWorkingDays ?? 0,
      presentDays: stats?.presentCount || 0,
      remoteDays: stats?.remoteCount || 0,
      absentDays: stats?.absentCount || 0,
      lateDays: stats?.lateCount || 0,
      onLeaveDays: stats?.onLeaveCount || 0,
      totalWorkHours,
      currentStatus,
      gpsCheck: verification.gpsCheck,
      wifiIpCheck: verification.wifiIpCheck,
      todayRecord: todayRecord
        ? {
            id: todayRecord.id,
            date: todayRecord.date,
            checkInTime: formatTimeString(todayRecord.clockInTime),
            checkOutTime: formatTimeString(todayRecord.clockOutTime),
            status:
              todayRecord.status === "late"
                ? "Late"
                : todayRecord.status === "remote"
                  ? "Remote"
                  : "Present",
            workHours: Number(((todayRecord.workMinutes || 0) / 60).toFixed(1)),
            lateMinutes: todayRecord.lateMinutes || 0,
            isLateCheckIn: (todayRecord.lateMinutes || 0) > 0,
            locationName:
              todayRecord.locationName || "Office Geofence Verified",
            note: todayRecord.note || undefined,
          }
        : undefined,
    });
  });

  // 3. Attendance History (Scoped by Month/Year with sensible limit)
  app.get<{
    Querystring: { month?: number; year?: number };
  }>("/history", async (request, reply) => {
    const userId = request.user.userId;
    const { month, year } = request.query || {};

    const conditions = [eq(attendanceRecords.userId, userId)];

    if (month && year) {
      const startOfMonth = new Date(year, month - 1, 1)
        .toISOString()
        .split("T")[0];
      const endOfMonth = new Date(year, month, 0).toISOString().split("T")[0];
      conditions.push(gte(attendanceRecords.date, startOfMonth));
      conditions.push(lte(attendanceRecords.date, endOfMonth));
    }

    const records = await db
      .select()
      .from(attendanceRecords)
      .where(and(...conditions))
      .orderBy(desc(attendanceRecords.date))
      .limit(60);

    const mapped = records.map((r) => ({
      id: r.id,
      date: r.date,
      checkInTime: formatTimeString(r.clockInTime),
      checkOutTime: formatTimeString(r.clockOutTime),
      status:
        r.status === "half_day"
          ? "HalfDay"
          : r.status === "late"
            ? "Late"
            : r.status === "remote"
              ? "Remote"
              : r.status === "on_leave"
                ? "OnLeave"
                : r.status === "absent"
                  ? "Absent"
                  : "Present",
      approvalStatus: r.approvalStatus,
      workHours: Number(((r.workMinutes || 0) / 60).toFixed(1)),
      lateMinutes: r.lateMinutes || 0,
      isLateCheckIn: (r.lateMinutes || 0) > 0,
      isEarlyCheckOut: (r.undertimeMinutes || 0) > 0,
      locationName: r.locationName || "Office Location",
      note: r.note || undefined,
    }));

    return reply.send(mapped);
  });

  // 3b. Team Daily Attendance Roster (Scoped by Organization & Manager Hierarchy)
  app.get<{
    Querystring: { date?: string; limit?: number; offset?: number };
  }>(
    "/team",
    {
      preHandler: [
        authorizeRoleOrPermission(
          ["admin", "hr", "manager", "director", "c_level", "payroll", "finance"],
          ["attendance:view", "attendance:approve"]
        ),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "No organization associated with user" });
      }

      const targetDate = request.query?.date || getNowInTimezone().date;
      const limit = Math.min(Math.max(1, Number(request.query?.limit) || 10), 50);
      const offset = Math.max(0, Number(request.query?.offset) || 0);
      const hasOrgScope = hasAnyEffectivePermission(await getUserEffectivePermissions(request.user.userId), ["employees:view_all", "employees:manage", "attendance:manage"]);

      const conditions = [
        eq(attendanceRecords.orgId, orgId),
        eq(attendanceRecords.date, targetDate),
        eq(users.isOrgAdmin, false),
      ];

      if (!hasOrgScope) {
        conditions.push(eq(users.managerId, request.user.userId));
      }

      const rows = await db
        .select({
          userId: attendanceRecords.userId,
          employeeName: users.name,
          employeeCode: users.employeeCode,
          departmentName: users.departmentName,
          date: attendanceRecords.date,
          status: attendanceRecords.status,
          clockInTime: attendanceRecords.clockInTime,
          clockOutTime: attendanceRecords.clockOutTime,
          locationName: attendanceRecords.locationName,
          branchId: attendanceRecords.branchId,
          lateMinutes: attendanceRecords.lateMinutes,
        })
        .from(attendanceRecords)
        .innerJoin(users, eq(attendanceRecords.userId, users.id))
        .where(and(...conditions))
        .orderBy(users.employeeCode)
        .limit(limit)
        .offset(offset);

      return reply.send(
        rows.map((r) => ({
          userId: r.userId,
          employeeName: r.employeeName,
          employeeCode: r.employeeCode,
          departmentName: r.departmentName,
          date: r.date,
          status: r.status,
          checkInTime: formatTimeString(r.clockInTime) || null,
          checkOutTime: formatTimeString(r.clockOutTime) || null,
          locationName: r.locationName || null,
          branchId: r.branchId || null,
          lateMinutes: r.lateMinutes || 0,
        }))
      );
    }
  );

  // 4. Precision Check-In (Multi-Office Haversine Evaluation & Remote Prompt)
  app.post<{
    Body: {
      latitude?: number;
      longitude?: number;
      accuracy?: number;
      deviceId?: string;
      isMockLocation?: boolean;
      address?: string;
      isRemoteConfirmed?: boolean;
      remoteReason?: string;
      notes?: string;
    };
  }>("/check-in", async (request, reply) => {
    const { userId, orgId } = request.user;
    const body = request.body || {};
    const now = new Date();
    const localNow = getNowInTimezone(now);
    const today = localNow.date;
    const timeStr = localNow.time;

    const clientIp = normalizeIp(request.ip);
    let matchedBranch: typeof officeLocations.$inferSelect | null = null;
    let nearestBranch: typeof officeLocations.$inferSelect | null = null;
    let nearestDistance = Infinity;
    let isInGeofence = true;

    const verification = await getOrgVerificationSettings(orgId);
    let verifiedMethod: "wifi_ip" | "gps" | "manual" | "remote" = "manual";
    let verificationMessage = "Direct punch recorded (no GPS or Wi-Fi IP check required).";
    const branchesForCheck =
      (verification.wifiIpCheck || verification.gpsCheck) && orgId
        ? await db
            .select()
            .from(officeLocations)
            .where(
              and(
                eq(officeLocations.orgId, orgId),
                eq(officeLocations.isActive, true),
              ),
            )
        : [];
    const hasConfiguredIps = branchesForCheck.some((b) => (b.allowedIps?.length ?? 0) > 0);
    let ipMatchedBranch: typeof officeLocations.$inferSelect | null = null;
    if (verification.wifiIpCheck) {
      ipMatchedBranch = await findMatchingBranchByIp(clientIp, branchesForCheck);
      if (ipMatchedBranch) {
        matchedBranch = ipMatchedBranch;
        isInGeofence = true;
        verifiedMethod = "wifi_ip";
        verificationMessage = `Verified via Office Wi-Fi IP (${clientIp || "matched"}) at ${ipMatchedBranch.name}.`;
      }
    }

    if (verification.wifiIpCheck && !verification.gpsCheck && !ipMatchedBranch) {
      await db.insert(attendanceAuditLogs).values({
        orgId: orgId || null,
        actorId: userId,
        targetUserId: userId,
        action: "WIFI_IP_BLOCKED",
        severity: "warning",
        comment: `Check-in blocked outside allowed office Wi-Fi IP (${clientIp || "unknown"})`,
        metadata: JSON.stringify({
          punchType: "check_in",
          clientIp,
          deviceId: body.deviceId || null,
        }),
      });
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        clientIp,
        message: hasConfiguredIps
          ? `Office Wi-Fi required. Please connect to your office Wi-Fi to check in. (Detected IP: ${clientIp || "unknown"})`
          : `Office Wi-Fi IP check is enabled, but no office Wi-Fi IP is configured yet. Ask HR/Admin to add your office IP (${clientIp || "unknown"}) in Office Locations.`,
      });
    }

    if (verification.gpsCheck && !ipMatchedBranch) {
      if (body.isMockLocation) {
        await db.insert(attendanceAuditLogs).values({
          orgId: orgId || null,
          actorId: userId,
          targetUserId: userId,
          action: "MOCK_GPS_BLOCKED",
          severity: "critical",
          comment: `Fake GPS / Mock Location blocked on check-in (${body.latitude ?? "?"}, ${body.longitude ?? "?"})`,
          metadata: JSON.stringify({
            punchType: "check_in",
            latitude: body.latitude,
            longitude: body.longitude,
            deviceId: body.deviceId || null,
          }),
        });
        return reply.status(403).send({
          statusCode: 403,
          error: "Forbidden",
          message: "Mock Location / Fake GPS detected. Check-in is blocked and this incident has been logged.",
        });
      }

      if (branchesForCheck.length > 0 && body.latitude && body.longitude) {
        for (const branch of branchesForCheck) {
          const dist = getDistanceInMeters(
            body.latitude,
            body.longitude,
            parseFloat(branch.latitude),
            parseFloat(branch.longitude),
          );

          if (dist < nearestDistance) {
            nearestDistance = dist;
            nearestBranch = branch;
          }

          if (dist <= branch.radiusMeters) {
            matchedBranch = branch;
            nearestDistance = dist;
            break;
          }
        }
      }

      isInGeofence = matchedBranch !== null;
      if (isInGeofence && matchedBranch) {
        verifiedMethod = "gps";
        const distLabel = Number.isFinite(nearestDistance) ? `${nearestDistance}m from ` : "";
        verificationMessage = `Verified via GPS location (${distLabel}${matchedBranch.name}).`;
      } else if (branchesForCheck.length > 0 && !body.isRemoteConfirmed) {
        const nearestName = nearestBranch?.name || "the office";
        const distanceDisplay = Number.isFinite(nearestDistance)
          ? nearestDistance < 1000
            ? `${nearestDistance}m`
            : `${(nearestDistance / 1000).toFixed(1)}km`
          : "unknown distance";
        const msg = verification.wifiIpCheck
          ? `You are not in range or office Wi-Fi IP is not connected (Detected IP: ${clientIp || "unknown"}, Nearest: ${nearestName}, ${distanceDisplay} away). Do you want to check in as remote?`
          : `You are not within range of any office (Nearest: ${nearestName}, ${distanceDisplay} away). Do you want to submit a Remote Check-In?`;

        return reply.send({
          requiresRemoteConfirmation: true,
          nearestBranchName: nearestName,
          nearestBranchId: nearestBranch?.id,
          distanceMeters: Number.isFinite(nearestDistance) ? nearestDistance : null,
          clientIp,
          message: msg,
        });
      } else if (!isInGeofence) {
        verifiedMethod = "remote";
        verificationMessage = "Remote / outsite check-in submitted for approval.";
      }
    }

    // Determine status & location using org/employee shift rules
    const effectiveShift = await getEffectiveShiftForUser(orgId, userId, today);
    const { lateMinutes, isLate, isHalfDay } = evaluateCheckInTiming(now, effectiveShift);

    let punchStatus = "present";
    let locationName =
      verifiedMethod === "wifi_ip" && ipMatchedBranch
        ? `${ipMatchedBranch.name} (Wi-Fi IP: ${clientIp || "matched"})`
        : !verification.gpsCheck
          ? (body.address?.trim() || "Direct Punch (GPS Disabled)")
          : (matchedBranch?.name || "Office Geofence Verified");
    const isOutsideGeofence = !isInGeofence;
    const approvalStatus = isOutsideGeofence ? "pending" : "approved";

    if (isOutsideGeofence) {
      punchStatus = "remote";
      const distKm = (nearestDistance / 1000).toFixed(1);
      locationName = body.address?.trim()
        ? `${body.address.trim()} (Outsite)`
        : `Outsite (${distKm}km from ${nearestBranch?.name || "Office"})`;
    } else if (isHalfDay) {
      punchStatus = "half_day";
    } else if (isLate) {
      punchStatus = "late";
    }

    const note =
      body.remoteReason ||
      body.notes ||
      (isOutsideGeofence ? "Remote Check-In" : null);

    // 1. Guard against duplicate check-in
    const [existing] = await db
      .select()
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.userId, userId),
          eq(attendanceRecords.date, today),
        ),
      )
      .limit(1);

    if (existing?.clockInTime && !existing.clockOutTime) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: `You are already checked in for today at ${formatTimeString(existing.clockInTime)}. Please check out when your shift ends.`,
      });
    }

    if (existing?.clockInTime && existing.clockOutTime) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: `Attendance for today has already been completed (Checked out at ${formatTimeString(existing.clockOutTime)}).`,
      });
    }

    // 2. Immutable Raw Punch Audit Log
    await db.insert(attendancePunches).values({
      orgId: orgId || null,
      userId,
      punchType: "check_in",
      punchTime: now,
      latitude: body.latitude?.toString() || "0",
      longitude: body.longitude?.toString() || "0",
      accuracy: body.accuracy?.toString() || null,
      distanceMeters: nearestDistance === Infinity ? null : nearestDistance,
      branchId: matchedBranch?.id || nearestBranch?.id || null,
      isOutsideGeofence,
      isMockLocation: false,
      deviceId: body.deviceId || null,
      address: body.address?.trim() || null,
      note,
    });

    // 3. Daily Summary Record (store IP for Wi-Fi IP check-in, geofence coords for GPS/remote)
    const recordLat = verifiedMethod === "wifi_ip" ? null : body.latitude?.toString() ?? null;
    const recordLng = verifiedMethod === "wifi_ip" ? null : body.longitude?.toString() ?? null;
    const recordAccuracy = verifiedMethod === "wifi_ip" ? null : body.accuracy?.toString() ?? null;
    const recordIp = verifiedMethod === "wifi_ip" ? (clientIp || null) : null;
    let record;
    if (existing) {
      const [updated] = await db
        .update(attendanceRecords)
        .set({
          clockInTime: timeStr,
          status: punchStatus,
          approvalStatus,
          lateMinutes,
          latitude: recordLat,
          longitude: recordLng,
          accuracy: recordAccuracy,
          deviceId: body.deviceId,
          ipAddress: recordIp,
          locationName,
          branchId: matchedBranch?.id || nearestBranch?.id || null,
          source:
            verifiedMethod === "wifi_ip"
              ? "ip_office"
              : verifiedMethod === "gps" || verifiedMethod === "remote"
                ? "mobile_geo"
                : "manual",
          note,
          updatedAt: new Date(),
        })
        .where(eq(attendanceRecords.id, existing.id))
        .returning();
      record = updated;
    } else {
      const [created] = await db
        .insert(attendanceRecords)
        .values({
          orgId: orgId || null,
          userId,
          branchId: matchedBranch?.id || nearestBranch?.id || null,
          date: today,
          clockInTime: timeStr,
          status: punchStatus,
          approvalStatus,
          lateMinutes,
          workMinutes: 0,
          latitude: recordLat,
          longitude: recordLng,
          accuracy: recordAccuracy,
          deviceId: body.deviceId,
          ipAddress: recordIp,
          locationName,
          source:
            verifiedMethod === "wifi_ip"
              ? "ip_office"
              : verifiedMethod === "gps" || verifiedMethod === "remote"
                ? "mobile_geo"
                : "manual",
          note,
        })
        .returning();
      record = created;
    }

    return reply.send({
      id: record.id,
      date: record.date,
      checkInTime: formatTimeString(record.clockInTime),
      status:
        record.status === "half_day"
          ? "HalfDay"
          : record.status === "late"
            ? "Late"
            : record.status === "remote"
              ? "Remote"
              : "Present",
      approvalStatus: record.approvalStatus,
      lateMinutes: record.lateMinutes || 0,
      isLateCheckIn: (record.lateMinutes || 0) > 0,
      workHours: 0,
      locationName: record.locationName,
      isOutsideGeofence,
      verifiedBy: verifiedMethod,
      verificationMessage,
      note: record.note,
    });
  });

  // 5. Precision Check-Out
  app.post<{
    Body: {
      latitude?: number;
      longitude?: number;
      deviceId?: string;
      isMockLocation?: boolean;
      address?: string;
      isRemoteConfirmed?: boolean;
      remoteReason?: string;
      notes?: string;
    };
  }>("/check-out", async (request, reply) => {
    const { userId, orgId } = request.user;
    const body = request.body || {};
    const now = new Date();
    const localNow = getNowInTimezone(now);
    const today = localNow.date;
    const timeStr = localNow.time;

    const clientIp = normalizeIp(request.ip);
    let matchedBranch: typeof officeLocations.$inferSelect | null = null;
    let nearestBranch: typeof officeLocations.$inferSelect | null = null;
    let nearestDistance = Infinity;
    let isInGeofence = true;

    const verification = await getOrgVerificationSettings(orgId);
    let verifiedMethod: "wifi_ip" | "gps" | "manual" | "remote" = "manual";
    let verificationMessage = "Direct punch recorded (no GPS or Wi-Fi IP check required).";
    const branchesForCheck =
      (verification.wifiIpCheck || verification.gpsCheck) && orgId
        ? await db
            .select()
            .from(officeLocations)
            .where(
              and(
                eq(officeLocations.orgId, orgId),
                eq(officeLocations.isActive, true),
              ),
            )
        : [];
    const hasConfiguredIps = branchesForCheck.some((b) => (b.allowedIps?.length ?? 0) > 0);
    let ipMatchedBranch: typeof officeLocations.$inferSelect | null = null;
    if (verification.wifiIpCheck) {
      ipMatchedBranch = await findMatchingBranchByIp(clientIp, branchesForCheck);
      if (ipMatchedBranch) {
        matchedBranch = ipMatchedBranch;
        isInGeofence = true;
        verifiedMethod = "wifi_ip";
        verificationMessage = `Verified via Office Wi-Fi IP (${clientIp || "matched"}) at ${ipMatchedBranch.name}.`;
      }
    }

    if (verification.wifiIpCheck && !verification.gpsCheck && !ipMatchedBranch) {
      await db.insert(attendanceAuditLogs).values({
        orgId: orgId || null,
        actorId: userId,
        targetUserId: userId,
        action: "WIFI_IP_BLOCKED",
        severity: "warning",
        comment: `Check-out blocked outside allowed office Wi-Fi IP (${clientIp || "unknown"})`,
        metadata: JSON.stringify({
          punchType: "check_out",
          clientIp,
          deviceId: body.deviceId || null,
        }),
      });
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        clientIp,
        message: hasConfiguredIps
          ? `Office Wi-Fi required. Please connect to your office Wi-Fi to check out. (Detected IP: ${clientIp || "unknown"})`
          : `Office Wi-Fi IP check is enabled, but no office Wi-Fi IP is configured yet. Ask HR/Admin to add your office IP (${clientIp || "unknown"}) in Office Locations.`,
      });
    }

    if (verification.gpsCheck && !ipMatchedBranch) {
      if (body.isMockLocation) {
        await db.insert(attendanceAuditLogs).values({
          orgId: orgId || null,
          actorId: userId,
          targetUserId: userId,
          action: "MOCK_GPS_BLOCKED",
          severity: "critical",
          comment: `Fake GPS / Mock Location blocked on check-out (${body.latitude ?? "?"}, ${body.longitude ?? "?"})`,
          metadata: JSON.stringify({
            punchType: "check_out",
            latitude: body.latitude,
            longitude: body.longitude,
            deviceId: body.deviceId || null,
          }),
        });
        return reply.status(403).send({
          statusCode: 403,
          error: "Forbidden",
          message: "Mock Location / Fake GPS detected. Check-out is blocked and this incident has been logged.",
        });
      }

      if (branchesForCheck.length > 0 && body.latitude && body.longitude) {
        for (const branch of branchesForCheck) {
          const dist = getDistanceInMeters(
            body.latitude,
            body.longitude,
            parseFloat(branch.latitude),
            parseFloat(branch.longitude),
          );

          if (dist < nearestDistance) {
            nearestDistance = dist;
            nearestBranch = branch;
          }

          if (dist <= branch.radiusMeters) {
            matchedBranch = branch;
            nearestDistance = dist;
            break;
          }
        }
      }

      isInGeofence = matchedBranch !== null;
      if (isInGeofence && matchedBranch) {
        verifiedMethod = "gps";
        const distLabel = Number.isFinite(nearestDistance) ? `${nearestDistance}m from ` : "";
        verificationMessage = `Verified via GPS location (${distLabel}${matchedBranch.name}).`;
      } else if (branchesForCheck.length > 0 && !body.isRemoteConfirmed) {
        const nearestName = nearestBranch?.name || "the office";
        const distanceDisplay = Number.isFinite(nearestDistance)
          ? nearestDistance < 1000
            ? `${nearestDistance}m`
            : `${(nearestDistance / 1000).toFixed(1)}km`
          : "unknown distance";
        const msg = verification.wifiIpCheck
          ? `You are not in range or office Wi-Fi IP is not connected (Detected IP: ${clientIp || "unknown"}, Nearest: ${nearestName}, ${distanceDisplay} away). Do you want to check out as remote?`
          : `You are not within range of any office (Nearest: ${nearestName}, ${distanceDisplay} away). Do you want to submit a Remote Check-Out?`;

        return reply.send({
          requiresRemoteConfirmation: true,
          nearestBranchName: nearestName,
          nearestBranchId: nearestBranch?.id,
          distanceMeters: Number.isFinite(nearestDistance) ? nearestDistance : null,
          clientIp,
          message: msg,
        });
      } else if (!isInGeofence) {
        verifiedMethod = "remote";
        verificationMessage = "Remote / outsite check-out recorded.";
      }
    }

    const isOutsideGeofence = !isInGeofence;
    const note =
      body.remoteReason ||
      body.notes ||
      (isOutsideGeofence ? "Remote Check-Out" : null);

    // 1. Guard against invalid check-out
    const [existing] = await db
      .select()
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.userId, userId),
          eq(attendanceRecords.date, today),
        ),
      )
      .limit(1);

    if (!existing || !existing.clockInTime) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: "Cannot check out without an active check-in record for today.",
      });
    }

    if (existing.clockOutTime) {
      return reply.status(400).send({
        statusCode: 400,
        error: "Bad Request",
        message: `You have already checked out for today at ${formatTimeString(existing.clockOutTime)}.`,
      });
    }

    // 2. Immutable Raw Punch Audit Log
    await db.insert(attendancePunches).values({
      orgId: orgId || null,
      userId,
      punchType: "check_out",
      punchTime: now,
      latitude: body.latitude?.toString() || "0",
      longitude: body.longitude?.toString() || "0",
      distanceMeters: nearestDistance === Infinity ? null : nearestDistance,
      branchId: matchedBranch?.id || nearestBranch?.id || null,
      isOutsideGeofence,
      isMockLocation: false,
      deviceId: body.deviceId || null,
      note,
    });

    // 3. Daily Summary Record
    let workMinutes = 480; // default 8h
    if (existing.clockInTime) {
      const [inH, inM] = existing.clockInTime.split(":").map(Number);
      const totalIn = inH * 60 + inM;
      const totalOut = localNow.hours * 60 + localNow.minutes;
      workMinutes = Math.max(0, totalOut - totalIn);
    }

    const [updated] = await db
      .update(attendanceRecords)
      .set({
        clockOutTime: timeStr,
        workMinutes,
        updatedAt: new Date(),
      })
      .where(eq(attendanceRecords.id, existing.id))
      .returning();
    const record = updated;

    return reply.send({
      id: record.id,
      date: record.date,
      checkInTime: formatTimeString(record.clockInTime),
      checkOutTime: formatTimeString(record.clockOutTime),
      status:
        record.status === "late"
          ? "Late"
          : record.status === "remote"
            ? "Remote"
            : "Present",
      workHours: Number(((record.workMinutes || 0) / 60).toFixed(1)),
      locationName: record.locationName,
      isOutsideGeofence,
      note: record.note,
    });
  });

  // 9. Manager / HR Proxy Punch (Record attendance on behalf of employee with specific office branch)
  app.post<{
    Body: {
      targetUserId: string;
      punchType: "check_in" | "check_out";
      branchId: string;
      timestamp?: string; // HH:mm:ss
      date?: string; // YYYY-MM-DD
      reason: string;
      note?: string;
    };
  }>(
    "/proxy-punch",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "c_level"], ["attendance:approve", "attendance:manage"])] },
    async (request, reply) => {
      const caller = request.user;
      const body = request.body;

      if (
        !body ||
        !body.targetUserId ||
        !body.branchId ||
        !body.punchType ||
        !body.reason
      ) {
        return reply.status(400).send({
          statusCode: 400,
          message:
            "targetUserId, branchId, punchType ('check_in' | 'check_out'), and reason are required.",
        });
      }

      if (!["check_in", "check_out"].includes(body.punchType)) {
        return reply.status(400).send({
          statusCode: 400,
          message: "punchType must be either 'check_in' or 'check_out'.",
        });
      }

      // Verify target user exists and perform Object-Level Authorization (IDOR check)
      const [targetUser] = await db
        .select()
        .from(users)
        .where(
          and(
            eq(users.id, body.targetUserId),
            caller.orgId ? eq(users.orgId, caller.orgId) : undefined,
          ),
        )
        .limit(1);

      if (!targetUser) {
        return reply.status(404).send({
          statusCode: 404,
          message: "Employee not found in your organization.",
        });
      }

      // Manager authorization: If caller is manager, target user must report to them
      const hasOrgScope = hasAnyEffectivePermission(await getUserEffectivePermissions(caller.userId), ["employees:view_all", "employees:manage", "attendance:manage"]);
      if (!hasOrgScope && targetUser.managerId !== caller.userId) {
        return reply.status(403).send({
          statusCode: 403,
          message:
            "You can only submit proxy punches for your direct team members.",
        });
      }

      // Verify selected office branch exists and is active
      const [branch] = await db
        .select()
        .from(officeLocations)
        .where(
          and(
            eq(officeLocations.id, body.branchId),
            caller.orgId ? eq(officeLocations.orgId, caller.orgId) : undefined,
            eq(officeLocations.isActive, true),
          ),
        )
        .limit(1);

      if (!branch) {
        return reply.status(400).send({
          statusCode: 400,
          message: "Selected office branch not found or is currently inactive.",
        });
      }

      const now = new Date();
      const localNow = getNowInTimezone(now);
      const targetDate = body.date || localNow.date;
      const timeStr = body.timestamp || localNow.time;

      const [inH, inM] = timeStr.split(":").map(Number);
      const isLate =
        body.punchType === "check_in" && (inH > 9 || (inH === 9 && inM > 15));
      const lateMinutes = isLate ? (inH - 9) * 60 + inM : 0;
      const punchStatus = isLate ? "late" : "present";

      const auditRemark = `[Proxy Punch by ${caller.name || caller.email} (${caller.role})] Reason: ${body.reason}${body.note ? ` - ${body.note}` : ""}`;

      // Atomic multi-table database transaction
      const result = await db.transaction(async (tx) => {
        // 1. Immutable Raw Punch Audit Log
        const [punch] = await tx
          .insert(attendancePunches)
          .values({
            orgId: caller.orgId || null,
            userId: targetUser.id,
            punchType: body.punchType,
            punchTime: now,
            latitude: branch.latitude,
            longitude: branch.longitude,
            distanceMeters: 0,
            branchId: branch.id,
            isOutsideGeofence: false,
            isMockLocation: false,
            note: auditRemark,
          })
          .returning();

        // 2. Fetch existing daily attendance record
        const [existingRecord] = await tx
          .select()
          .from(attendanceRecords)
          .where(
            and(
              eq(attendanceRecords.userId, targetUser.id),
              eq(attendanceRecords.date, targetDate),
            ),
          )
          .limit(1);

        let finalRecord;
        if (body.punchType === "check_in") {
          if (existingRecord) {
            const [updated] = await tx
              .update(attendanceRecords)
              .set({
                clockInTime: timeStr,
                status: punchStatus,
                lateMinutes,
                latitude: branch.latitude,
                longitude: branch.longitude,
                locationName: branch.name,
                branchId: branch.id,
                source: "manual",
                isRegularized: true,
                regularizedBy: caller.userId,
                regularizeReason: auditRemark,
                note: body.note || auditRemark,
                updatedAt: new Date(),
              })
              .where(eq(attendanceRecords.id, existingRecord.id))
              .returning();
            finalRecord = updated;
          } else {
            const [created] = await tx
              .insert(attendanceRecords)
              .values({
                orgId: caller.orgId || null,
                userId: targetUser.id,
                branchId: branch.id,
                date: targetDate,
                clockInTime: timeStr,
                status: punchStatus,
                lateMinutes,
                workMinutes: 0,
                latitude: branch.latitude,
                longitude: branch.longitude,
                locationName: branch.name,
                source: "manual",
                isRegularized: true,
                regularizedBy: caller.userId,
                regularizeReason: auditRemark,
                note: body.note || auditRemark,
              })
              .returning();
            finalRecord = created;
          }
        } else {
          // check_out
          const clockIn = existingRecord?.clockInTime;
          let workMinutes = 480;
          if (clockIn) {
            const [cInH, cInM] = clockIn.split(":").map(Number);
            workMinutes = Math.max(0, inH * 60 + inM - (cInH * 60 + cInM));
          }

          if (existingRecord) {
            const [updated] = await tx
              .update(attendanceRecords)
              .set({
                clockOutTime: timeStr,
                workMinutes,
                latitude: branch.latitude,
                longitude: branch.longitude,
                locationName: branch.name,
                branchId: branch.id,
                source: "manual",
                isRegularized: true,
                regularizedBy: caller.userId,
                regularizeReason: auditRemark,
                note: body.note || auditRemark,
                updatedAt: new Date(),
              })
              .where(eq(attendanceRecords.id, existingRecord.id))
              .returning();
            finalRecord = updated;
          } else {
            const [created] = await tx
              .insert(attendanceRecords)
              .values({
                orgId: caller.orgId || null,
                userId: targetUser.id,
                branchId: branch.id,
                date: targetDate,
                clockOutTime: timeStr,
                status: "present",
                workMinutes,
                latitude: branch.latitude,
                longitude: branch.longitude,
                locationName: branch.name,
                source: "manual",
                isRegularized: true,
                regularizedBy: caller.userId,
                regularizeReason: auditRemark,
                note: body.note || auditRemark,
              })
              .returning();
            finalRecord = created;
          }
        }

        return { punch, record: finalRecord };
      });

      return reply.status(200).send({
        message: `Successfully recorded proxy ${body.punchType === "check_in" ? "check-in" : "check-out"} for ${targetUser.name} at ${branch.name}.`,
        punch: result.punch,
        attendanceRecord: {
          id: result.record.id,
          date: result.record.date,
          checkInTime: formatTimeString(result.record.clockInTime),
          checkOutTime: formatTimeString(result.record.clockOutTime),
          status: result.record.status,
          locationName: result.record.locationName,
          workHours: Number(((result.record.workMinutes || 0) / 60).toFixed(1)),
          isRegularized: result.record.isRegularized,
        },
      });
    },
  );
};
