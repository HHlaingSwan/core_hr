import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, asc, desc, gte, lte, inArray, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  attendanceRecords,
  attendancePunches,
  officeLocations,
  attendanceRegularizations,
  shifts,
  shiftAssignments,
  attendanceAuditLogs,
} from "../../db/schema/attendance.js";
import { users } from "../../db/schema/users.js";
import { leaveRequests, publicHolidays } from "../../db/schema/leaves.js";
import { overtimeRecords, expenseClaims } from "../../db/schema/claims.js";
import { employeeLoans } from "../../db/schema/payroll.js";
import { organizations } from "../../db/schema/organizations.js";
import {
  authenticate,
  authorizeRoleOrPermission,
  getUserEffectivePermissions,
  hasAnyEffectivePermission,
} from "../../middleware/auth.js";
import { queueService } from "../../services/queue.service.js";
import { config } from "../../config/index.js";
import {
  findMatchingBranchByIp,
  normalizeIp,
  sanitizeAllowedIps,
} from "../../utils/ip-match.js";

interface EffectiveShiftConfig {
  startTime: string;
  endTime: string;
  gracePeriodMinutes: number;
  halfDayThresholdMinutes: number;
  workingDays: string[];
}

const DEFAULT_SHIFT_CONFIG: EffectiveShiftConfig = {
  startTime: "09:00:00",
  endTime: "17:00:00",
  gracePeriodMinutes: 15,
  halfDayThresholdMinutes: 120,
  workingDays: ["mon", "tue", "wed", "thu", "fri"],
};

async function getEffectiveShiftForUser(
  orgId: string | undefined,
  userId: string,
  dateStr: string,
): Promise<EffectiveShiftConfig> {
  if (!orgId) return DEFAULT_SHIFT_CONFIG;

  const [assignment] = await db
    .select({
      startTime: shifts.startTime,
      endTime: shifts.endTime,
      gracePeriodMinutes: shifts.gracePeriodMinutes,
      halfDayThresholdMinutes: shifts.halfDayThresholdMinutes,
      workingDays: shifts.workingDays,
    })
    .from(shiftAssignments)
    .innerJoin(shifts, eq(shiftAssignments.shiftId, shifts.id))
    .where(
      and(
        eq(shiftAssignments.userId, userId),
        lte(shiftAssignments.effectiveFrom, dateStr),
      ),
    )
    .orderBy(desc(shiftAssignments.effectiveFrom))
    .limit(1);

  if (assignment) return assignment;

  const [orgDefault] = await db
    .select({
      startTime: shifts.startTime,
      endTime: shifts.endTime,
      gracePeriodMinutes: shifts.gracePeriodMinutes,
      halfDayThresholdMinutes: shifts.halfDayThresholdMinutes,
      workingDays: shifts.workingDays,
    })
    .from(shifts)
    .where(and(eq(shifts.orgId, orgId), eq(shifts.isDefault, true)))
    .limit(1);

  return orgDefault || DEFAULT_SHIFT_CONFIG;
}

function getNowInTimezone(now = new Date(), timeZone = config.appTimezone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value || "00";
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const hour = get("hour");
  const minute = get("minute");
  const second = get("second");
  return {
    date: `${year}-${month}-${day}`,
    time: `${hour}:${minute}:${second}`,
    hours: Number(hour),
    minutes: Number(minute),
  };
}

function evaluateCheckInTiming(now: Date, shift: EffectiveShiftConfig) {
  const [startH, startM] = shift.startTime.split(":").map(Number);
  const startTotalMinutes = (startH || 9) * 60 + (startM || 0);
  const localNow = getNowInTimezone(now);
  const nowTotalMinutes = localNow.hours * 60 + localNow.minutes;
  const diffMinutes = Math.max(0, nowTotalMinutes - startTotalMinutes);
  const isLate = diffMinutes > shift.gracePeriodMinutes;
  const isHalfDay = diffMinutes > shift.halfDayThresholdMinutes;
  return {
    lateMinutes: isLate ? diffMinutes : 0,
    isLate,
    isHalfDay,
  };
}

// Haversine formula to compute exact distance in meters between two GPS coordinates
function getDistanceInMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371e3; // Earth radius in meters
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

function formatTimeString(time: string | null | undefined): string | undefined {
  if (!time) return undefined;
  const parts = time.split(":");
  if (parts.length < 2) return time;
  let hour = parseInt(parts[0], 10);
  const minute = parts[1];
  const ampm = hour >= 12 ? "PM" : "AM";
  hour = hour % 12;
  hour = hour ? hour : 12;
  const hourStr = hour < 10 ? `0${hour}` : `${hour}`;
  return `${hourStr}:${minute} ${ampm}`;
}

export const attendanceRoutes: FastifyPluginAsync = async (
  app: FastifyInstance,
) => {
  app.addHook("preHandler", authenticate);

  // 1. Get Organization Branches / Offices for Map & Geofence
  app.get<{ Querystring: { includeInactive?: string } }>("/branches", async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply
        .status(400)
        .send({ message: "No organization associated with user" });
    }

    const includeInactive = request.query?.includeInactive === "true";

    const branches = await db
      .select()
      .from(officeLocations)
      .where(
        includeInactive
          ? eq(officeLocations.orgId, orgId)
          : and(
              eq(officeLocations.orgId, orgId),
              eq(officeLocations.isActive, true),
            ),
      );

    return reply.send(branches);
  });

  // 1a. Detect Caller's Current IP (for Office Wi-Fi IP setup)
  const getOrgVerificationSettings = async (orgId?: string | null) => {
    if (!orgId) {
      return { gpsCheck: config.gpsCheck, wifiIpCheck: config.wifiIpCheck };
    }
    const [org] = await db
      .select({
        gpsCheck: organizations.gpsCheck,
        wifiIpCheck: organizations.wifiIpCheck,
      })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    return {
      gpsCheck: org?.gpsCheck ?? config.gpsCheck,
      wifiIpCheck: org?.wifiIpCheck ?? config.wifiIpCheck,
    };
  };

  app.get("/verification-settings", async (request, reply) => {
    const verification = await getOrgVerificationSettings(request.user.orgId);
    return reply.send(verification);
  });

  app.put<{
    Body: {
      gpsCheck?: boolean;
      wifiIpCheck?: boolean;
    };
  }>(
    "/verification-settings",
    {
      preHandler: [
        authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"]),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply
          .status(400)
          .send({ message: "Organization context is required" });
      }
      const updates: Partial<{
        gpsCheck: boolean;
        wifiIpCheck: boolean;
        updatedAt: Date;
      }> = { updatedAt: new Date() };
      if (typeof request.body?.gpsCheck === "boolean") {
        updates.gpsCheck = request.body.gpsCheck;
      }
      if (typeof request.body?.wifiIpCheck === "boolean") {
        updates.wifiIpCheck = request.body.wifiIpCheck;
      }
      const [updated] = await db
        .update(organizations)
        .set(updates)
        .where(eq(organizations.id, orgId))
        .returning({
          gpsCheck: organizations.gpsCheck,
          wifiIpCheck: organizations.wifiIpCheck,
        });
      if (!updated) {
        return reply.status(404).send({ message: "Organization not found" });
      }
      return reply.send({
        message: "Verification settings updated",
        gpsCheck: updated.gpsCheck,
        wifiIpCheck: updated.wifiIpCheck,
      });
    },
  );

  app.get("/my-ip", async (request, reply) => {
    const verification = await getOrgVerificationSettings(request.user.orgId);
    const ip = normalizeIp(request.ip);
    let ipMatched = false;
    let matchedBranchName: string | null = null;
    if (verification.wifiIpCheck && request.user.orgId) {
      const branches = await db
        .select()
        .from(officeLocations)
        .where(
          and(
            eq(officeLocations.orgId, request.user.orgId),
            eq(officeLocations.isActive, true),
          ),
        );
      const matched = await findMatchingBranchByIp(ip, branches);
      ipMatched = Boolean(matched);
      matchedBranchName = matched?.name ?? null;
    }
    return reply.send({
      ip,
      wifiIpCheck: verification.wifiIpCheck,
      gpsCheck: verification.gpsCheck,
      ipMatched,
      matchedBranchName,
    });
  });

  // 1b. Create Office Branch & Geofence (HR / Admin)
  app.post<{
    Body: {
      name: string;
      code?: string;
      latitude: string | number;
      longitude: string | number;
      radiusMeters?: number;
      address?: string;
      allowedIps?: string[];
    };
  }>(
    "/branches",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { name, code, latitude, longitude, radiusMeters = 200, address, allowedIps } = request.body || {};
      if (!name?.trim() || latitude === undefined || longitude === undefined || !address?.trim()) {
        return reply.status(400).send({ message: "name, latitude, longitude, and address are required" });
      }

      const [created] = await db
        .insert(officeLocations)
        .values({
          orgId,
          name: name.trim(),
          code: code?.trim() || null,
          latitude: String(latitude),
          longitude: String(longitude),
          radiusMeters: Math.max(20, Math.min(5000, Number(radiusMeters) || 200)),
          address: address?.trim() || null,
          allowedIps: sanitizeAllowedIps(allowedIps),
          isActive: true,
        })
        .returning();

      return reply.status(201).send(created);
    },
  );

  // 1c. Update Office Branch & Geofence
  app.put<{
    Params: { id: string };
    Body: {
      name?: string;
      code?: string;
      latitude?: string | number;
      longitude?: string | number;
      radiusMeters?: number;
      address?: string;
      allowedIps?: string[];
      isActive?: boolean;
    };
  }>(
    "/branches/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      const { id } = request.params;
      const body = request.body || {};

      const [existing] = await db
        .select()
        .from(officeLocations)
        .where(and(eq(officeLocations.id, id), orgId ? eq(officeLocations.orgId, orgId) : undefined))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ message: "Branch not found" });
      }

      const [updated] = await db
        .update(officeLocations)
        .set({
          name: body.name?.trim() ?? existing.name,
          code: body.code !== undefined ? body.code?.trim() || null : existing.code,
          latitude: body.latitude !== undefined ? String(body.latitude) : existing.latitude,
          longitude: body.longitude !== undefined ? String(body.longitude) : existing.longitude,
          radiusMeters:
            body.radiusMeters !== undefined
              ? Math.max(20, Math.min(5000, Number(body.radiusMeters) || 200))
              : existing.radiusMeters,
          address: body.address !== undefined ? body.address?.trim() || null : existing.address,
          allowedIps:
            body.allowedIps !== undefined
              ? sanitizeAllowedIps(body.allowedIps)
              : existing.allowedIps,
          isActive: typeof body.isActive === "boolean" ? body.isActive : existing.isActive,
        })
        .where(eq(officeLocations.id, id))
        .returning();

      return reply.send(updated);
    },
  );

  // 1d. Deactivate Office Branch
  app.delete<{ Params: { id: string } }>(
    "/branches/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      const { id } = request.params;
      const [updated] = await db
        .update(officeLocations)
        .set({ isActive: false })
        .where(and(eq(officeLocations.id, id), orgId ? eq(officeLocations.orgId, orgId) : undefined))
        .returning();

      if (!updated) {
        return reply.status(404).send({ message: "Branch not found" });
      }
      return reply.send({ message: "Branch deactivated", id: updated.id });
    },
  );

  // 1d-2. Resolve shortened Google Maps URLs to coordinates (SSRF-safe allowlist)
  app.post<{ Body: { url?: string } }>(
    "/resolve-map-link",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const rawUrl = request.body?.url?.trim();
      if (!rawUrl) {
        return reply.status(400).send({ message: "URL is required" });
      }

      const ALLOWED_HOSTS = new Set([
        "maps.app.goo.gl",
        "goo.gl",
        "www.google.com",
        "google.com",
        "maps.google.com",
      ]);

      const extractCoords = (targetUrl: string): { latitude: number; longitude: number } | null => {
        const patterns = [
          /@(-?\d+\.\d+),(-?\d+\.\d+)/,
          /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/,
          /[?&](?:q|ll|query)=(-?\d+\.\d+),(-?\d+\.\d+)/,
        ];
        for (const pattern of patterns) {
          const match = targetUrl.match(pattern);
          if (match) {
            const latitude = Number(match[1]);
            const longitude = Number(match[2]);
            if (
              Number.isFinite(latitude) &&
              Number.isFinite(longitude) &&
              latitude >= -90 &&
              latitude <= 90 &&
              longitude >= -180 &&
              longitude <= 180
            ) {
              return { latitude, longitude };
            }
          }
        }
        return null;
      };

      let currentUrl = rawUrl;
      for (let hop = 0; hop < 4; hop++) {
        let parsed: URL;
        try {
          parsed = new URL(currentUrl);
        } catch {
          return reply.status(400).send({ message: "Invalid map URL" });
        }

        if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
          return reply.status(400).send({ message: "Only Google Maps links are supported" });
        }

        const direct = extractCoords(currentUrl);
        if (direct) {
          return reply.send({ ...direct, resolvedUrl: currentUrl });
        }

        const res = await fetch(currentUrl, {
          method: "GET",
          redirect: "manual",
          headers: { "User-Agent": "WorkHub-MapResolver/1.0" },
        });
        const location = res.headers.get("location");
        if (!location) {
          break;
        }
        currentUrl = new URL(location, currentUrl).toString();
      }

      const finalCoords = extractCoords(currentUrl);
      if (!finalCoords) {
        return reply.status(422).send({ message: "Could not extract coordinates from that Google Maps link" });
      }
      return reply.send({ ...finalCoords, resolvedUrl: currentUrl });
    },
  );

  // 1e. Get Organization Shifts & Default Fixed Shift Config
  app.get("/shifts", async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }
    const orgShifts = await db.select().from(shifts).where(eq(shifts.orgId, orgId));
    const defaultShift = orgShifts.find((s) => s.isDefault) || {
      id: null,
      orgId,
      name: "Standard Office Shift",
      startTime: DEFAULT_SHIFT_CONFIG.startTime,
      endTime: DEFAULT_SHIFT_CONFIG.endTime,
      gracePeriodMinutes: DEFAULT_SHIFT_CONFIG.gracePeriodMinutes,
      halfDayThresholdMinutes: DEFAULT_SHIFT_CONFIG.halfDayThresholdMinutes,
      workingDays: DEFAULT_SHIFT_CONFIG.workingDays,
      isDefault: true,
      breakMinutes: 60,
    };
    return reply.send({ defaultShift, shifts: orgShifts });
  });

  // 1f. Update Organization Default Fixed Shift & Grace Period
  app.put<{
    Body: {
      name?: string;
      startTime: string;
      endTime: string;
      gracePeriodMinutes: number;
      halfDayThresholdMinutes: number;
      workingDays: string[];
      breakMinutes?: number;
    };
  }>(
    "/shifts/default",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const body = request.body || {};
      if (!body.startTime || !body.endTime) {
        return reply.status(400).send({ message: "startTime and endTime are required" });
      }

      const [existingDefault] = await db
        .select()
        .from(shifts)
        .where(and(eq(shifts.orgId, orgId), eq(shifts.isDefault, true)))
        .limit(1);

      const payload = {
        name: body.name?.trim() || "Standard Office Shift",
        startTime: body.startTime,
        endTime: body.endTime,
        gracePeriodMinutes: Math.max(0, Number(body.gracePeriodMinutes) || 0),
        halfDayThresholdMinutes: Math.max(15, Number(body.halfDayThresholdMinutes) || 120),
        workingDays: Array.isArray(body.workingDays) && body.workingDays.length > 0
          ? body.workingDays
          : DEFAULT_SHIFT_CONFIG.workingDays,
        breakMinutes: Math.max(0, Number(body.breakMinutes) || 60),
        isDefault: true,
      };

      if (existingDefault) {
        const [updated] = await db
          .update(shifts)
          .set(payload)
          .where(eq(shifts.id, existingDefault.id))
          .returning();
        return reply.send(updated);
      }

      const [created] = await db
        .insert(shifts)
        .values({ orgId, ...payload })
        .returning();
      return reply.status(201).send(created);
    },
  );

  // 1g. Create a Shift
  app.post<{
    Body: {
      name: string;
      startTime: string;
      endTime: string;
      gracePeriodMinutes?: number;
      halfDayThresholdMinutes?: number;
      workingDays?: string[];
      breakMinutes?: number;
      isDefault?: boolean;
    };
  }>(
    "/shifts",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const body = request.body || {};
      if (!body.name?.trim() || !body.startTime || !body.endTime) {
        return reply.status(400).send({ message: "name, startTime, and endTime are required" });
      }

      const existingShifts = await db
        .select({ id: shifts.id })
        .from(shifts)
        .where(eq(shifts.orgId, orgId))
        .limit(1);

      const shouldBeDefault = Boolean(body.isDefault) || existingShifts.length === 0;

      const created = await db.transaction(async (tx) => {
        if (shouldBeDefault) {
          await tx.update(shifts).set({ isDefault: false }).where(eq(shifts.orgId, orgId));
        }
        const [inserted] = await tx
          .insert(shifts)
          .values({
            orgId,
            name: body.name.trim(),
            startTime: body.startTime,
            endTime: body.endTime,
            gracePeriodMinutes: Math.max(0, Number(body.gracePeriodMinutes) ?? 15),
            halfDayThresholdMinutes: Math.max(15, Number(body.halfDayThresholdMinutes) ?? 120),
            workingDays:
              Array.isArray(body.workingDays) && body.workingDays.length > 0
                ? body.workingDays
                : DEFAULT_SHIFT_CONFIG.workingDays,
            breakMinutes: Math.max(0, Number(body.breakMinutes) ?? 60),
            isDefault: shouldBeDefault,
          })
          .returning();
        return inserted;
      });

      return reply.status(201).send(created);
    },
  );

  // 1h. Update a Shift by ID
  app.put<{
    Params: { id: string };
    Body: {
      name?: string;
      startTime?: string;
      endTime?: string;
      gracePeriodMinutes?: number;
      halfDayThresholdMinutes?: number;
      workingDays?: string[];
      breakMinutes?: number;
      isDefault?: boolean;
    };
  }>(
    "/shifts/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { id } = request.params;
      const body = request.body || {};

      const [existing] = await db
        .select()
        .from(shifts)
        .where(and(eq(shifts.id, id), eq(shifts.orgId, orgId)))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ message: "Shift not found" });
      }

      const updated = await db.transaction(async (tx) => {
        if (body.isDefault) {
          await tx.update(shifts).set({ isDefault: false }).where(eq(shifts.orgId, orgId));
        }
        const [row] = await tx
          .update(shifts)
          .set({
            name: body.name?.trim() || existing.name,
            startTime: body.startTime || existing.startTime,
            endTime: body.endTime || existing.endTime,
            gracePeriodMinutes:
              body.gracePeriodMinutes !== undefined
                ? Math.max(0, Number(body.gracePeriodMinutes) || 0)
                : existing.gracePeriodMinutes,
            halfDayThresholdMinutes:
              body.halfDayThresholdMinutes !== undefined
                ? Math.max(15, Number(body.halfDayThresholdMinutes) || 120)
                : existing.halfDayThresholdMinutes,
            workingDays:
              Array.isArray(body.workingDays) && body.workingDays.length > 0
                ? body.workingDays
                : existing.workingDays,
            breakMinutes:
              body.breakMinutes !== undefined
                ? Math.max(0, Number(body.breakMinutes) || 0)
                : existing.breakMinutes,
            isDefault: body.isDefault !== undefined ? Boolean(body.isDefault) : existing.isDefault,
          })
          .where(and(eq(shifts.id, id), eq(shifts.orgId, orgId)))
          .returning();
        return row;
      });

      return reply.send(updated);
    },
  );

  // 1i. Delete a Shift by ID
  app.delete<{ Params: { id: string } }>(
    "/shifts/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { id } = request.params;

      const [existing] = await db
        .select()
        .from(shifts)
        .where(and(eq(shifts.id, id), eq(shifts.orgId, orgId)))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ message: "Shift not found" });
      }
      if (existing.isDefault) {
        return reply.status(400).send({ message: "Cannot delete the default shift. Set another shift as default first." });
      }

      await db.delete(shifts).where(and(eq(shifts.id, id), eq(shifts.orgId, orgId)));
      return reply.send({ message: "Shift deleted", id });
    },
  );

  // 2. Attendance Summary (Optimized with Database SQL Aggregations)
  app.get("/summary", async (request, reply) => {
    const userId = request.user.userId;
    const now = new Date();
    const today = getNowInTimezone(now).date;
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth(); // 0-indexed; same calendar as today's ISO date

    const startOfMonth = new Date(Date.UTC(year, month, 1)).toISOString().split("T")[0];
    const endOfMonth = new Date(Date.UTC(year, month + 1, 0)).toISOString().split("T")[0];

    // Single indexed query for today's punch record
    const [todayRecord] = await db
      .select()
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.userId, userId),
          eq(attendanceRecords.date, today),
        ),
      )
      .limit(1);

    let currentStatus: "NotCheckedIn" | "CheckedIn" | "CheckedOut" =
      "NotCheckedIn";
    if (todayRecord) {
      if (todayRecord.clockInTime && !todayRecord.clockOutTime) {
        currentStatus = "CheckedIn";
      } else if (todayRecord.clockInTime && todayRecord.clockOutTime) {
        currentStatus = "CheckedOut";
      }
    }

    // High-performance single PostgreSQL aggregation query for the current month
    const [stats] = await db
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
      );

    const totalWorkHours = Number(((stats?.totalMinutes || 0) / 60).toFixed(1));

    // Count this user's scheduled days in the month, including assignment changes
    // and excluding holidays for their organization/branch. Keep the aggregation in SQL.
    const workingDays = await db.execute<{ totalWorkingDays: number }>(sql`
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
    `);

    const verification = await getOrgVerificationSettings(request.user.orgId);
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
    Querystring: { date?: string };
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
        .orderBy(users.employeeCode);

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

  // 5. Submit Attendance Regularization Request
  app.post("/regularize", async (request, reply) => {
    const userId = request.user.userId;
    const orgId = request.user.orgId;
    const body = request.body as {
      date: string;
      requestedClockIn?: string;
      requestedClockOut?: string;
      reason: string;
    };

    if (!body || !body.date || !body.reason) {
      return reply.status(400).send({
        statusCode: 400,
        message: "Date and reason are required fields for regularization.",
      });
    }

    // Check if user already has a pending regularization for this exact date
    const [existingPending] = await db
      .select()
      .from(attendanceRegularizations)
      .where(
        and(
          eq(attendanceRegularizations.userId, userId),
          eq(attendanceRegularizations.date, body.date),
          eq(attendanceRegularizations.status, "pending"),
        ),
      )
      .limit(1);

    if (existingPending) {
      return reply.status(409).send({
        statusCode: 409,
        message:
          "A pending regularization request already exists for this date.",
      });
    }

    // Check if an existing attendanceRecord exists for this date
    const [existingRecord] = await db
      .select()
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.userId, userId),
          eq(attendanceRecords.date, body.date),
        ),
      )
      .limit(1);

    const [created] = await db
      .insert(attendanceRegularizations)
      .values({
        orgId: orgId || null,
        userId,
        attendanceRecordId: existingRecord?.id || null,
        date: body.date,
        requestedClockIn: body.requestedClockIn || null,
        requestedClockOut: body.requestedClockOut || null,
        reason: body.reason,
        status: "pending",
      })
      .returning();

    return reply.status(201).send(created);
  });

  // 6. Get My Regularization Requests
  app.get("/regularize/my-requests", async (request, reply) => {
    const userId = request.user.userId;

    const requests = await db
      .select()
      .from(attendanceRegularizations)
      .where(eq(attendanceRegularizations.userId, userId))
      .orderBy(desc(attendanceRegularizations.createdAt));

    return reply.send(requests);
  });

  // 7. Get Pending Regularization Requests (Manager/HR/Admin)
  app.get(
    "/regularize/pending",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "c_level"], ["attendance:approve", "attendance:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      const hasOrgScope = hasAnyEffectivePermission(await getUserEffectivePermissions(request.user.userId), ["employees:view_all", "employees:manage", "attendance:manage"]);
      const callerId = request.user.userId;

      const query = db
        .select({
          id: attendanceRegularizations.id,
          orgId: attendanceRegularizations.orgId,
          userId: attendanceRegularizations.userId,
          attendanceRecordId: attendanceRegularizations.attendanceRecordId,
          date: attendanceRegularizations.date,
          requestedClockIn: attendanceRegularizations.requestedClockIn,
          requestedClockOut: attendanceRegularizations.requestedClockOut,
          reason: attendanceRegularizations.reason,
          status: attendanceRegularizations.status,
          createdAt: attendanceRegularizations.createdAt,
          employeeName: users.name,
          employeeCode: users.employeeCode,
          departmentName: users.departmentName,
          managerId: users.managerId,
        })
        .from(attendanceRegularizations)
        .innerJoin(users, eq(attendanceRegularizations.userId, users.id))
        .where(
          and(
            orgId ? eq(attendanceRegularizations.orgId, orgId) : undefined,
            eq(attendanceRegularizations.status, "pending"),
            !hasOrgScope
              ? eq(users.managerId, callerId)
              : undefined,
          ),
        )
        .orderBy(desc(attendanceRegularizations.createdAt));

      const pending = await query;
      return reply.send(pending);
    },
  );

  // 8. Review Regularization Request (Atomic Multi-Table Mutation)
  app.put(
    "/regularize/:id/review",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "c_level"], ["attendance:approve"])] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { status, comment } = request.body as {
        status: "approved" | "rejected";
        comment?: string;
      };
      const approverId = request.user.userId;
      const hasOrgScope = hasAnyEffectivePermission(await getUserEffectivePermissions(request.user.userId), ["employees:view_all", "employees:manage", "attendance:manage"]);
      const orgId = request.user.orgId;

      if (!status || !["approved", "rejected"].includes(status)) {
        return reply.status(400).send({
          statusCode: 400,
          message:
            "Invalid review decision. Status must be 'approved' or 'rejected'.",
        });
      }

      // Execute within an atomic SQL transaction
      const result = await db.transaction(async (tx) => {
        // Fetch request with requesting employee info for IDOR / authorization check
        const [reg] = await tx
          .select({
            request: attendanceRegularizations,
            employeeManagerId: users.managerId,
          })
          .from(attendanceRegularizations)
          .innerJoin(users, eq(attendanceRegularizations.userId, users.id))
          .where(
            and(
              eq(attendanceRegularizations.id, id),
              orgId ? eq(attendanceRegularizations.orgId, orgId) : undefined,
            ),
          )
          .limit(1);

        if (!reg) {
          throw {
            statusCode: 404,
            message: "Attendance regularization request not found.",
          };
        }

        if (reg.request.status !== "pending") {
          throw {
            statusCode: 400,
            message: `This request has already been ${reg.request.status}.`,
          };
        }

        // Object-level authorization check: manager can only review their direct reports
        if (
          !hasOrgScope &&
          reg.employeeManagerId !== approverId
        ) {
          throw {
            statusCode: 403,
            message:
              "You can only approve or reject regularizations for your direct team members.",
          };
        }

        // Update the regularization row
        const [updatedReg] = await tx
          .update(attendanceRegularizations)
          .set({
            status,
            approverId,
            approverComment: comment || null,
            reviewedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(attendanceRegularizations.id, id))
          .returning();

        // If approved, update or create attendance_records
        if (status === "approved") {
          const reqItem = reg.request;
          const [existingRecord] = await tx
            .select()
            .from(attendanceRecords)
            .where(
              and(
                eq(attendanceRecords.userId, reqItem.userId),
                eq(attendanceRecords.date, reqItem.date),
              ),
            )
            .limit(1);

          const finalIn =
            reqItem.requestedClockIn ||
            existingRecord?.clockInTime ||
            "09:00:00";
          const finalOut =
            reqItem.requestedClockOut ||
            existingRecord?.clockOutTime ||
            "17:00:00";

          let workMinutes = 480;
          if (finalIn && finalOut) {
            const [inH, inM] = finalIn.split(":").map(Number);
            const [outH, outM] = finalOut.split(":").map(Number);
            workMinutes = Math.max(0, outH * 60 + outM - (inH * 60 + inM));
          }

          if (existingRecord) {
            await tx
              .update(attendanceRecords)
              .set({
                clockInTime: finalIn,
                clockOutTime: finalOut,
                workMinutes,
                status: "present",
                isRegularized: true,
                regularizedBy: approverId,
                regularizeReason: reqItem.reason,
                updatedAt: new Date(),
              })
              .where(eq(attendanceRecords.id, existingRecord.id));
          } else {
            await tx.insert(attendanceRecords).values({
              orgId: reqItem.orgId,
              userId: reqItem.userId,
              date: reqItem.date,
              clockInTime: finalIn,
              clockOutTime: finalOut,
              workMinutes,
              status: "present",
              isRegularized: true,
              regularizedBy: approverId,
              regularizeReason: reqItem.reason,
              source: "manual",
            });
          }
        }

        return updatedReg;
      });

      return reply.send({
        message: `Regularization request successfully ${status}.`,
        regularization: result,
      });
    },
  );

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

  // 10. Outsite Duty Pending Approvals (Line Manager / HR)
  app.get(
    "/outsite/pending",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "c_level"], ["attendance:approve"])] },
    async (request, reply) => {
      const callerId = request.user.userId;
      const hasOrgScope = hasAnyEffectivePermission(await getUserEffectivePermissions(callerId), ["employees:view_all", "employees:manage", "attendance:manage"]);
      const orgId = request.user.orgId;

      const rows = await db
        .select({
          id: attendanceRecords.id,
          userId: attendanceRecords.userId,
          employeeName: users.name,
          employeeCode: users.employeeCode,
          departmentName: users.departmentName,
          date: attendanceRecords.date,
          clockInTime: attendanceRecords.clockInTime,
          clockOutTime: attendanceRecords.clockOutTime,
          latitude: attendanceRecords.latitude,
          longitude: attendanceRecords.longitude,
          locationName: attendanceRecords.locationName,
          note: attendanceRecords.note,
          approvalStatus: attendanceRecords.approvalStatus,
        })
        .from(attendanceRecords)
        .innerJoin(users, eq(attendanceRecords.userId, users.id))
        .where(
          and(
            orgId ? eq(attendanceRecords.orgId, orgId) : undefined,
            eq(attendanceRecords.status, "remote"),
            eq(attendanceRecords.approvalStatus, "pending"),
            !hasOrgScope ? eq(users.managerId, callerId) : undefined,
          ),
        )
        .orderBy(desc(attendanceRecords.date));

      return reply.send(
        rows.map((r) => ({
          ...r,
          clockInTime: formatTimeString(r.clockInTime) || null,
          clockOutTime: formatTimeString(r.clockOutTime) || null,
        })),
      );
    },
  );

  // 11. Review Outsite Duty Request (Approve / Reject)
  app.put<{
    Params: { id: string };
    Body: { status: "approved" | "rejected"; comment?: string };
  }>(
    "/outsite/:id/review",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "c_level"], ["attendance:approve"])] },
    async (request, reply) => {
      const { id } = request.params;
      const { status, comment } = request.body || {};
      const approverId = request.user.userId;
      
      const orgId = request.user.orgId;

      if (!status || !["approved", "rejected"].includes(status)) {
        return reply.status(400).send({ message: "Status must be 'approved' or 'rejected'" });
      }

      const [existing] = await db
        .select({
          record: attendanceRecords,
          managerId: users.managerId,
          employeeName: users.name,
        })
        .from(attendanceRecords)
        .innerJoin(users, eq(attendanceRecords.userId, users.id))
        .where(
          and(
            eq(attendanceRecords.id, id),
            orgId ? eq(attendanceRecords.orgId, orgId) : undefined,
          ),
        )
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ message: "Outsite attendance record not found" });
      }

      const effective = await getUserEffectivePermissions(approverId);
      const hasOrgScope = hasAnyEffectivePermission(effective, [
        "employees:view_all",
        "employees:manage",
        "attendance:manage",
      ]);
      if (!hasOrgScope && existing.managerId !== approverId) {
        return reply.status(403).send({
          message: "You can only review outsite requests for your direct team members.",
        });
      }

      const updated = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(attendanceRecords)
          .set({
            approvalStatus: status,
            approvedBy: approverId,
            approvedAt: new Date(),
            approvalComment: comment?.trim() || null,
            updatedAt: new Date(),
          })
          .where(eq(attendanceRecords.id, id))
          .returning();

        await tx.insert(attendanceAuditLogs).values({
          orgId: orgId || null,
          actorId: approverId,
          targetUserId: existing.record.userId,
          action: status === "approved" ? "OUTSITE_APPROVED" : "OUTSITE_REJECTED",
          severity: status === "rejected" ? "warning" : "info",
          comment:
            comment?.trim() ||
            `Outsite duty on ${existing.record.date} for ${existing.employeeName} ${status}`,
        });

        return row;
      });

      if (orgId) {
        await queueService
          .enqueue({
            orgId,
            recipientUserIds: [existing.record.userId],
            title: `Outsite Duty ${status === "approved" ? "Approved" : "Rejected"}`,
            body:
              comment?.trim() ||
              `Your outsite duty on ${existing.record.date} has been ${status}.`,
            category: "approvals",
            data: { type: "outsite_review", recordId: id, status },
          })
          .catch(() => {});
      }

      return reply.send({
        message: `Outsite duty ${status}`,
        record: updated,
      });
    },
  );

  // 12. Daily Attendance Logs & Real-time Counts (HR / Admin / Manager)
  app.get<{ Querystring: { date?: string } }>(
    "/daily-logs",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "finance", "c_level"], ["attendance:view"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const targetDate = request.query.date || new Date().toISOString().split("T")[0];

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
        logs,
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
          status: params.status ?? existing.status,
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
          status: params.status || "present",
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
        status: params.status || record.status,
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

  // 15. Whole-Month Org Attendance & Final Salary Calculation Report (HR / Admin / Finance / Payroll)
  app.get<{
    Querystring: {
      month?: string;
      branchId?: string;
      departmentId?: string;
      search?: string;
      taxRate?: string;
      ssbEmployeeRate?: string;
      ssbEmployerRate?: string;
      ssbCap?: string;
      includeDaily?: string;
    };
  }>(
    "/monthly-report",
    {
      preHandler: [
        authorizeRoleOrPermission(
          ["admin", "hr", "finance", "payroll", "c_level"],
          ["attendance:view", "payroll:process", "employees:salary:view"],
        ),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }

      const nowLocal = getNowInTimezone();
      const todayStr = nowLocal.date;
      const defaultMonth = todayStr.slice(0, 7);
      const month =
        request.query?.month && /^\d{4}-\d{2}$/.test(request.query.month)
          ? request.query.month
          : defaultMonth;

      const [yearNum, monthNum] = month.split("-").map(Number);
      const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
      const startDate = `${month}-01`;
      const endDate = `${month}-${String(lastDay).padStart(2, "0")}`;

      const branchIdFilter = request.query?.branchId?.trim() || undefined;
      const departmentIdFilter = request.query?.departmentId?.trim() || undefined;
      const searchFilter = request.query?.search?.trim().toLowerCase() || "";
      const includeDaily = request.query?.includeDaily !== "false";

      const parseNumParam = (val: string | undefined, fallback: number, min = 0, max = 100000000) => {
        if (val === undefined || val === "") return fallback;
        const n = Number(val);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
      };

      const taxRatePct = parseNumParam(request.query?.taxRate, 0, 0, 50);
      const ssbEmployeeRatePct = parseNumParam(request.query?.ssbEmployeeRate, 2, 0, 20);
      const ssbEmployerRatePct = parseNumParam(request.query?.ssbEmployerRate, 3, 0, 20);
      const ssbCap = parseNumParam(request.query?.ssbCap, 300000, 0, 100000000);

      const userConditions = [
        eq(users.orgId, orgId),
        eq(users.active, true),
        eq(users.isOrgAdmin, false),
      ];
      if (branchIdFilter) userConditions.push(eq(users.branchId, branchIdFilter));
      if (departmentIdFilter) userConditions.push(eq(users.departmentId, departmentIdFilter));

      const [
        orgRows,
        orgEmployeesRaw,
        orgBranches,
        orgShifts,
        monthRecords,
        monthLeaves,
        monthHolidays,
        monthOvertime,
        monthClaims,
        activeLoans,
      ] = await Promise.all([
        db
          .select({ currency: organizations.currency, name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, orgId))
          .limit(1),
        db
          .select({
            id: users.id,
            employeeCode: users.employeeCode,
            name: users.name,
            email: users.email,
            branchId: users.branchId,
            departmentId: users.departmentId,
            departmentName: users.departmentName,
            designation: users.designation,
            baseSalary: users.baseSalary,
            allowances: users.allowances,
            bankName: users.bankName,
            bankAccountNumber: users.bankAccountNumber,
          })
          .from(users)
          .where(and(...userConditions))
          .orderBy(asc(users.employeeCode)),
        db
          .select({ id: officeLocations.id, name: officeLocations.name })
          .from(officeLocations)
          .where(eq(officeLocations.orgId, orgId)),
        db
          .select({
            id: shifts.id,
            name: shifts.name,
            startTime: shifts.startTime,
            endTime: shifts.endTime,
            workingDays: shifts.workingDays,
            isDefault: shifts.isDefault,
          })
          .from(shifts)
          .where(eq(shifts.orgId, orgId)),
        db
          .select()
          .from(attendanceRecords)
          .where(
            and(
              eq(attendanceRecords.orgId, orgId),
              gte(attendanceRecords.date, startDate),
              lte(attendanceRecords.date, endDate),
            ),
          )
          .orderBy(asc(attendanceRecords.date)),
        db
          .select({
            userId: leaveRequests.userId,
            leaveType: leaveRequests.leaveType,
            startDate: leaveRequests.startDate,
            endDate: leaveRequests.endDate,
            isHalfDay: leaveRequests.isHalfDay,
            daysCount: leaveRequests.daysCount,
            status: leaveRequests.status,
          })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.orgId, orgId),
              inArray(leaveRequests.status, ["approved", "sent_payroll", "completed"]),
              lte(leaveRequests.startDate, endDate),
              gte(leaveRequests.endDate, startDate),
            ),
          ),
        db
          .select({
            branchId: publicHolidays.branchId,
            date: publicHolidays.date,
            name: publicHolidays.name,
          })
          .from(publicHolidays)
          .where(
            and(
              eq(publicHolidays.orgId, orgId),
              gte(publicHolidays.date, startDate),
              lte(publicHolidays.date, endDate),
            ),
          ),
        db
          .select({
            userId: overtimeRecords.userId,
            hours: overtimeRecords.hours,
            rateMultiplier: overtimeRecords.rateMultiplier,
          })
          .from(overtimeRecords)
          .where(
            and(
              eq(overtimeRecords.orgId, orgId),
              inArray(overtimeRecords.status, ["approved", "payroll_ready", "paid"]),
              gte(overtimeRecords.date, startDate),
              lte(overtimeRecords.date, endDate),
            ),
          ),
        db
          .select({
            userId: expenseClaims.userId,
            amount: expenseClaims.amount,
          })
          .from(expenseClaims)
          .where(
            and(
              eq(expenseClaims.orgId, orgId),
              inArray(expenseClaims.status, ["Approved", "Reimbursed"]),
              gte(expenseClaims.expenseDate, startDate),
              lte(expenseClaims.expenseDate, endDate),
            ),
          ),
        db
          .select({
            userId: employeeLoans.userId,
            monthlyInstallment: employeeLoans.monthlyInstallment,
            remainingBalance: employeeLoans.remainingBalance,
          })
          .from(employeeLoans)
          .where(and(eq(employeeLoans.orgId, orgId), eq(employeeLoans.status, "Active"))),
      ]);

      const orgEmployees = searchFilter
        ? orgEmployeesRaw.filter(
            (e) =>
              e.name.toLowerCase().includes(searchFilter) ||
              e.employeeCode.toLowerCase().includes(searchFilter) ||
              (e.departmentName || "").toLowerCase().includes(searchFilter),
          )
        : orgEmployeesRaw;

      const empIds = orgEmployees.map((e) => e.id);
      const userShiftRows =
        empIds.length > 0
          ? await db
              .select({
                userId: shiftAssignments.userId,
                shiftId: shiftAssignments.shiftId,
                effectiveFrom: shiftAssignments.effectiveFrom,
              })
              .from(shiftAssignments)
              .where(
                and(
                  inArray(shiftAssignments.userId, empIds),
                  lte(shiftAssignments.effectiveFrom, endDate),
                ),
              )
              .orderBy(desc(shiftAssignments.effectiveFrom))
          : [];

      const branchMap = new Map(orgBranches.map((b) => [b.id, b.name]));
      const shiftMap = new Map(orgShifts.map((s) => [s.id, s]));
      const defaultShift = orgShifts.find((s) => s.isDefault) || orgShifts[0] || {
        id: null,
        name: "Standard Shift",
        startTime: DEFAULT_SHIFT_CONFIG.startTime,
        endTime: DEFAULT_SHIFT_CONFIG.endTime,
        workingDays: DEFAULT_SHIFT_CONFIG.workingDays,
      };

      const latestShiftByUser = new Map<string, typeof defaultShift>();
      for (const row of userShiftRows) {
        if (!latestShiftByUser.has(row.userId)) {
          const found = shiftMap.get(row.shiftId);
          if (found) latestShiftByUser.set(row.userId, found);
        }
      }

      const recordsByUser = new Map<string, Map<string, (typeof monthRecords)[number]>>();
      for (const rec of monthRecords) {
        let userMap = recordsByUser.get(rec.userId);
        if (!userMap) {
          userMap = new Map();
          recordsByUser.set(rec.userId, userMap);
        }
        userMap.set(rec.date, rec);
      }

      const leavesByUser = new Map<string, typeof monthLeaves>();
      for (const lv of monthLeaves) {
        const list = leavesByUser.get(lv.userId) || [];
        list.push(lv);
        leavesByUser.set(lv.userId, list);
      }

      const otByUser = new Map<string, typeof monthOvertime>();
      for (const ot of monthOvertime) {
        const list = otByUser.get(ot.userId) || [];
        list.push(ot);
        otByUser.set(ot.userId, list);
      }

      const claimsByUser = new Map<string, number>();
      for (const c of monthClaims) {
        claimsByUser.set(c.userId, (claimsByUser.get(c.userId) || 0) + (parseFloat(c.amount) || 0));
      }

      const loansByUser = new Map<string, number>();
      for (const l of activeLoans) {
        const rem = parseFloat(l.remainingBalance) || 0;
        const inst = parseFloat(l.monthlyInstallment) || 0;
        const due = Math.min(rem, inst);
        if (due > 0) {
          loansByUser.set(l.userId, (loansByUser.get(l.userId) || 0) + due);
        }
      }

      const dowKeys = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
      const monthDates: Array<{ date: string; day: number; dow: string }> = [];
      for (let d = 1; d <= lastDay; d++) {
        const dateStr = `${month}-${String(d).padStart(2, "0")}`;
        const dow = dowKeys[new Date(Date.UTC(yearNum, monthNum - 1, d)).getUTCDay()];
        monthDates.push({ date: dateStr, day: d, dow });
      }

      const currency = orgRows[0]?.currency || "MMK";

      const totals = {
        employeeCount: orgEmployees.length,
        totalPresentDays: 0,
        totalLateDays: 0,
        totalHalfDays: 0,
        totalRemoteDays: 0,
        totalPaidLeaveDays: 0,
        totalUnpaidLeaveDays: 0,
        totalAbsentDays: 0,
        totalWorkHours: 0,
        totalLateMinutes: 0,
        totalUndertimeMinutes: 0,
        totalOvertimeHours: 0,
        totalBaseSalary: 0,
        totalAllowances: 0,
        totalOvertimePay: 0,
        totalClaimsReimbursement: 0,
        totalGrossEarnings: 0,
        totalLateDeduction: 0,
        totalUndertimeDeduction: 0,
        totalAbsentDeduction: 0,
        totalUnpaidLeaveDeduction: 0,
        totalAttendanceDeduction: 0,
        totalSsbEmployee: 0,
        totalSsbEmployer: 0,
        totalIncomeTax: 0,
        totalLoanInstallment: 0,
        totalDeductions: 0,
        totalNetPay: 0,
      };

      const employeesReport = orgEmployees.map((emp) => {
        const empShift = latestShiftByUser.get(emp.id) || defaultShift;
        const workingDaysSet = new Set(
          (empShift.workingDays?.length ? empShift.workingDays : DEFAULT_SHIFT_CONFIG.workingDays).map((d) =>
            d.toLowerCase(),
          ),
        );

        const holidayMap = new Map<string, string>();
        for (const h of monthHolidays) {
          if (!h.branchId || h.branchId === emp.branchId) {
            holidayMap.set(h.date, h.name);
          }
        }

        const empRecords = recordsByUser.get(emp.id);
        const empLeaves = leavesByUser.get(emp.id) || [];

        let workingDaysInMonth = 0;
        let presentDays = 0;
        let lateDays = 0;
        let halfDays = 0;
        let remoteDays = 0;
        let paidLeaveDays = 0;
        let unpaidLeaveDays = 0;
        let absentDays = 0;
        let holidayDays = 0;
        let weekendDays = 0;
        let upcomingDays = 0;
        let totalWorkMinutes = 0;
        let totalLateMinutes = 0;
        let totalUndertimeMinutes = 0;
        let attendanceOvertimeMinutes = 0;

        const daily: Array<{
          date: string;
          day: number;
          dow: string;
          status: string;
          clockInTime: string | null;
          clockOutTime: string | null;
          workHours: number;
          lateMinutes: number;
          undertimeMinutes: number;
          note: string | null;
        }> = [];

        for (const { date: dateStr, day, dow } of monthDates) {
          const isHoliday = holidayMap.has(dateStr);
          const isScheduledDay = workingDaysSet.has(dow) && !isHoliday;
          if (isScheduledDay) workingDaysInMonth += 1;

          const rec = empRecords?.get(dateStr);
          const matchingLeave = empLeaves.find((l) => l.startDate <= dateStr && l.endDate >= dateStr);

          let dayStatus = "weekend";
          let note: string | null = rec?.note || rec?.regularizeReason || null;

          if (rec) {
            totalWorkMinutes += rec.workMinutes || 0;
            totalLateMinutes += rec.lateMinutes || 0;
            totalUndertimeMinutes += rec.undertimeMinutes || 0;
            attendanceOvertimeMinutes += rec.overtimeMinutes || 0;

            if (rec.status === "remote") {
              if (rec.approvalStatus === "rejected") {
                dayStatus = "absent";
                if (isScheduledDay) absentDays += 1;
              } else {
                dayStatus = "remote";
                remoteDays += 1;
              }
            } else if (rec.status === "late") {
              dayStatus = "late";
              lateDays += 1;
            } else if (rec.status === "half_day") {
              dayStatus = "half_day";
              halfDays += 1;
            } else if (rec.status === "on_leave") {
              const isUnpaid = Boolean(
                matchingLeave && matchingLeave.leaveType.toLowerCase().includes("unpaid"),
              );
              dayStatus = isUnpaid ? "unpaid_leave" : "on_leave";
              const weight = matchingLeave?.isHalfDay ? 0.5 : 1;
              if (isUnpaid) unpaidLeaveDays += weight;
              else paidLeaveDays += weight;
            } else if (rec.status === "absent") {
              dayStatus = "absent";
              absentDays += 1;
            } else {
              dayStatus = "present";
              presentDays += 1;
            }
          } else if (matchingLeave && isScheduledDay) {
            const isUnpaid = matchingLeave.leaveType.toLowerCase().includes("unpaid");
            const weight = matchingLeave.isHalfDay ? 0.5 : 1;
            dayStatus = isUnpaid ? "unpaid_leave" : "on_leave";
            note = `${matchingLeave.leaveType} Leave${matchingLeave.isHalfDay ? " (Half-Day)" : ""}`;
            if (isUnpaid) unpaidLeaveDays += weight;
            else paidLeaveDays += weight;
          } else if (isHoliday) {
            dayStatus = "holiday";
            holidayDays += 1;
            note = holidayMap.get(dateStr) || "Public Holiday";
          } else if (!workingDaysSet.has(dow)) {
            dayStatus = "weekend";
            weekendDays += 1;
          } else if (dateStr > todayStr) {
            dayStatus = "upcoming";
            upcomingDays += 1;
          } else {
            dayStatus = "absent";
            absentDays += 1;
          }

          if (includeDaily) {
            daily.push({
              date: dateStr,
              day,
              dow,
              status: dayStatus,
              clockInTime: formatTimeString(rec?.clockInTime) || null,
              clockOutTime: formatTimeString(rec?.clockOutTime) || null,
              workHours: rec ? Number(((rec.workMinutes || 0) / 60).toFixed(2)) : 0,
              lateMinutes: rec?.lateMinutes || 0,
              undertimeMinutes: rec?.undertimeMinutes || 0,
              note,
            });
          }
        }

        const baseSalary = Math.round(parseFloat(emp.baseSalary || "0") || 0);
        const allowances = Math.round(parseFloat(emp.allowances || "0") || 0);
        const divisorDays = workingDaysInMonth > 0 ? workingDaysInMonth : 26;
        const dailyRate = baseSalary / divisorDays;
        const hourlyRate = dailyRate / 8;
        const minuteRate = hourlyRate / 60;

        const empOtList = otByUser.get(emp.id) || [];
        const approvedOtHours = empOtList.reduce((sum, o) => sum + (parseFloat(o.hours) || 0), 0);
        const overtimePay = Math.round(
          empOtList.reduce(
            (sum, o) => sum + (parseFloat(o.hours) || 0) * hourlyRate * (parseFloat(o.rateMultiplier) || 2),
            0,
          ),
        );
        const claimsReimbursement = Math.round(claimsByUser.get(emp.id) || 0);
        const grossEarnings = Math.round(baseSalary + allowances + overtimePay + claimsReimbursement);

        const lateDeduction = Math.round(totalLateMinutes * minuteRate);
        const undertimeDeduction = Math.round(totalUndertimeMinutes * minuteRate);
        const absentDeduction = Math.round((absentDays + halfDays * 0.5) * dailyRate);
        const unpaidLeaveDeduction = Math.round(unpaidLeaveDays * dailyRate);
        const totalAttendanceDeduction =
          lateDeduction + undertimeDeduction + absentDeduction + unpaidLeaveDeduction;

        const ssbWage = Math.min(grossEarnings, ssbCap);
        const ssbEmployee =
          grossEarnings > 0 ? Math.round(ssbWage * (ssbEmployeeRatePct / 100)) : 0;
        const ssbEmployer =
          grossEarnings > 0 ? Math.round(ssbWage * (ssbEmployerRatePct / 100)) : 0;
        const incomeTax = Math.round(grossEarnings * (taxRatePct / 100));
        const loanInstallment = Math.round(loansByUser.get(emp.id) || 0);

        const totalDeductions = Math.round(
          totalAttendanceDeduction + ssbEmployee + incomeTax + loanInstallment,
        );
        const netPay = Math.max(0, grossEarnings - totalDeductions);
        const workHours = Number((totalWorkMinutes / 60).toFixed(2));
        const overtimeHours = Number(
          (approvedOtHours > 0 ? approvedOtHours : attendanceOvertimeMinutes / 60).toFixed(2),
        );

        totals.totalPresentDays += presentDays;
        totals.totalLateDays += lateDays;
        totals.totalHalfDays += halfDays;
        totals.totalRemoteDays += remoteDays;
        totals.totalPaidLeaveDays += paidLeaveDays;
        totals.totalUnpaidLeaveDays += unpaidLeaveDays;
        totals.totalAbsentDays += absentDays;
        totals.totalWorkHours = Number((totals.totalWorkHours + workHours).toFixed(2));
        totals.totalLateMinutes += totalLateMinutes;
        totals.totalUndertimeMinutes += totalUndertimeMinutes;
        totals.totalOvertimeHours = Number((totals.totalOvertimeHours + overtimeHours).toFixed(2));
        totals.totalBaseSalary += baseSalary;
        totals.totalAllowances += allowances;
        totals.totalOvertimePay += overtimePay;
        totals.totalClaimsReimbursement += claimsReimbursement;
        totals.totalGrossEarnings += grossEarnings;
        totals.totalLateDeduction += lateDeduction;
        totals.totalUndertimeDeduction += undertimeDeduction;
        totals.totalAbsentDeduction += absentDeduction;
        totals.totalUnpaidLeaveDeduction += unpaidLeaveDeduction;
        totals.totalAttendanceDeduction += totalAttendanceDeduction;
        totals.totalSsbEmployee += ssbEmployee;
        totals.totalSsbEmployer += ssbEmployer;
        totals.totalIncomeTax += incomeTax;
        totals.totalLoanInstallment += loanInstallment;
        totals.totalDeductions += totalDeductions;
        totals.totalNetPay += netPay;

        return {
          userId: emp.id,
          employeeCode: emp.employeeCode,
          employeeName: emp.name,
          email: emp.email,
          branchId: emp.branchId,
          branchName: (emp.branchId && branchMap.get(emp.branchId)) || "Unassigned",
          departmentId: emp.departmentId,
          departmentName: emp.departmentName || "General",
          designation: emp.designation || "Staff",
          shiftName: empShift.name,
          bankName: emp.bankName || null,
          bankAccountNumber: emp.bankAccountNumber || null,
          attendance: {
            workingDaysInMonth,
            presentDays,
            lateDays,
            halfDays,
            remoteDays,
            paidLeaveDays,
            unpaidLeaveDays,
            absentDays,
            holidayDays,
            weekendDays,
            upcomingDays,
            workedDays: Number((presentDays + lateDays + remoteDays + halfDays * 0.5).toFixed(1)),
            payableDays: Number(
              Math.max(0, workingDaysInMonth - absentDays - unpaidLeaveDays - halfDays * 0.5).toFixed(1),
            ),
            totalWorkHours: workHours,
            totalLateMinutes,
            totalUndertimeMinutes,
            overtimeHours,
          },
          salary: {
            currency,
            baseSalary,
            allowances,
            dailyRate: Math.round(dailyRate),
            hourlyRate: Math.round(hourlyRate),
            overtimePay,
            claimsReimbursement,
            grossEarnings,
            lateDeduction,
            undertimeDeduction,
            absentDeduction,
            unpaidLeaveDeduction,
            totalAttendanceDeduction,
            ssbEmployee,
            ssbEmployer,
            incomeTax,
            loanInstallment,
            totalDeductions,
            netPay,
          },
          ...(includeDaily ? { daily } : {}),
        };
      });

      return reply.send({
        month,
        startDate,
        endDate,
        daysInMonth: lastDay,
        currency,
        config: {
          taxRatePct,
          ssbEmployeeRatePct,
          ssbEmployerRatePct,
          ssbCap,
        },
        totals,
        employees: employeesReport,
      });
    },
  );
};
