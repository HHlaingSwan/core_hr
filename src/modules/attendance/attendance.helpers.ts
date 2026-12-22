import { eq, and, desc, lte } from "drizzle-orm";
import { db } from "../../db/index.js";
import { shifts, shiftAssignments } from "../../db/schema/attendance.js";
import { organizations } from "../../db/schema/organizations.js";
import { cacheService } from "../../services/cache.service.js";
import { config } from "../../config/index.js";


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

async function getOrgVerificationSettings(orgId?: string | null) {
  if (!orgId) {
    return { gpsCheck: config.gpsCheck, wifiIpCheck: config.wifiIpCheck };
  }
  return cacheService.getOrSet(
    `omni:org:verification:${orgId}`,
    async () => {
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
    },
    300,
  );
}

export {
  type EffectiveShiftConfig,
  DEFAULT_SHIFT_CONFIG,
  getEffectiveShiftForUser,
  getOrgVerificationSettings,
  getNowInTimezone,
  evaluateCheckInTiming,
  getDistanceInMeters,
  formatTimeString,
};
