import { create } from "zustand";
import * as SecureStore from "expo-secure-store";
import {
  acquirePunchLocation,
  DEFAULT_OFFICE,
  CORPORATE_OFFICES,
  OfficeLocation,
} from "../utils/geoUtils";
import { attendanceApi } from "../api/attendanceApi";
import {
  AttendanceRecordDto,
  AttendanceSummaryDto,
  CheckInPromptResponseDto,
} from "../types";

// Helper to determine if a check-in time is late (>= 09:15 AM)
export function checkIsLate(timeStr: string | null): boolean {
  if (!timeStr) return false;
  try {
    const parts = timeStr.trim().split(" ");
    const timePart = parts[0];
    const meridiem = parts[1]?.toUpperCase() || "AM";
    const [hStr, mStr] = timePart.split(":");
    let hours = parseInt(hStr, 10);
    const minutes = parseInt(mStr || "0", 10);
    if (meridiem === "PM" && hours !== 12) hours += 12;
    if (meridiem === "AM" && hours === 12) hours = 0;
    // Late cutoff is 09:15 AM
    return hours > 9 || (hours === 9 && minutes >= 15);
  } catch {
    return false;
  }
}

// Helper to determine if current time is before shift end (18:00 / 06:00 PM)
export function checkIsEarlyDeparture(timeStr: string | null): boolean {
  if (!timeStr) return false;
  try {
    const parts = timeStr.trim().split(" ");
    const timePart = parts[0];
    const meridiem = parts[1]?.toUpperCase() || "AM";
    const [hStr, mStr] = timePart.split(":");
    let hours = parseInt(hStr, 10);
    const minutes = parseInt(mStr || "0", 10);
    if (meridiem === "PM" && hours !== 12) hours += 12;
    if (meridiem === "AM" && hours === 12) hours = 0;
    // Shift ends at 18:00 (06:00 PM = 1080 minutes)
    return hours * 60 + minutes < 18 * 60;
  } catch {
    return false;
  }
}

export interface PunchLocationInfo {
  locationLabel: string;
  address?: string;
  isMocked?: boolean;
  verificationStatus: "verified" | "remote" | "unverified";
  distanceMeters?: number | null;
  formattedDistance?: string | null;
  coords?: { latitude: number; longitude: number } | null;
}

export interface PunchModalData {
  type: "check_out_warning" | "check_out_confirmed" | "remote_request";
  actionType?: "check_in" | "check_out";
  isLate?: boolean;
  isEarlyDeparture?: boolean;
  time: string;
  title: string;
  message: string;
  location?: PunchLocationInfo;
}

export interface PunchSuccessData {
  type: "check_in" | "check_out";
  time: string;
  locationLabel?: string;
}

interface AttendanceState {
  currentTime: string;
  isCheckedIn: boolean;
  checkInTime: string | null;
  checkOutTime: string | null;
  isLate: boolean;
  isCompletedToday: boolean;
  isLoading: boolean;
  isLocating: boolean;
  error: string | null;
  lastLocation: PunchLocationInfo | null;
  punchModal: PunchModalData | null;
  punchSuccess: PunchSuccessData | null;
  offices: OfficeLocation[];
  summary: AttendanceSummaryDto | null;
  history: AttendanceRecordDto[];

  initializeAttendance: () => Promise<void>;
  fetchSummary: () => Promise<void>;
  fetchHistory: (month?: number, year?: number) => Promise<void>;
  tickClock: () => void;
  punchToggle: () => Promise<void>;
  confirmCheckOut: (notes?: string) => Promise<void>;
  confirmRemotePunch: (
    actionType: "check_in" | "check_out",
    reason?: string
  ) => Promise<void>;
  closePunchModal: () => void;
  dismissPunchSuccess: () => void;
  resetAttendanceDev: () => Promise<void>;
}

const DEFAULT_VERIFIED_LOCATION: PunchLocationInfo = {
  locationLabel: DEFAULT_OFFICE.name,
  verificationStatus: "verified",
  formattedDistance: "35m",
  distanceMeters: 35,
};

export const useAttendanceStore = create<AttendanceState>((set, get) => ({
  currentTime: new Date().toLocaleTimeString(),
  isCheckedIn: false,
  checkInTime: null,
  checkOutTime: null,
  isLate: false,
  isCompletedToday: false,
  isLoading: false,
  isLocating: false,
  error: null,
  lastLocation: DEFAULT_VERIFIED_LOCATION,
  punchModal: null,
  punchSuccess: null,
  offices: CORPORATE_OFFICES,
  summary: null,
  history: [],

  tickClock: () => {
    set({ currentTime: new Date().toLocaleTimeString() });
  },

  closePunchModal: () => {
    set({ punchModal: null });
  },

  dismissPunchSuccess: () => {
    set({ punchSuccess: null });
  },

  resetAttendanceDev: async () => {
    try {
      await SecureStore.deleteItemAsync("hr_attendance_status");
      await SecureStore.deleteItemAsync("hr_attendance_checkin_time");
      await SecureStore.deleteItemAsync("hr_attendance_checkout_time");
      await SecureStore.deleteItemAsync("hr_attendance_date");
      await SecureStore.deleteItemAsync("hr_attendance_location");
    } catch {}
    set({
      isCheckedIn: false,
      checkInTime: null,
      checkOutTime: null,
      isLate: false,
      isCompletedToday: false,
      lastLocation: null,
      punchModal: null,
    });
  },

  fetchSummary: async () => {
    try {
      set({ error: null });
      const summary = await attendanceApi.getSummary();
      if (summary) {
        const todayRecord = summary.todayRecord;
        const hasCheckIn = Boolean(todayRecord?.checkInTime);
        const hasCheckOut = Boolean(todayRecord?.checkOutTime);

        set({
          summary,
          isCheckedIn: summary.currentStatus === "CheckedIn" || (hasCheckIn && !hasCheckOut),
          checkInTime: todayRecord?.checkInTime || null,
          checkOutTime: todayRecord?.checkOutTime || null,
          isCompletedToday: summary.currentStatus === "CheckedOut" || (hasCheckIn && hasCheckOut),
          isLate: checkIsLate(todayRecord?.checkInTime || null),
        });
      }
    } catch (err: any) {
      set({ error: err?.message || "Failed to load attendance summary" });
    }
  },

  fetchHistory: async (month?: number, year?: number) => {
    try {
      set({ error: null });
      const history = await attendanceApi.getHistory(month, year);
      if (history) {
        set({ history });
      }
    } catch (err: any) {
      set({ error: err?.message || "Failed to load attendance records" });
    }
  },

  initializeAttendance: async () => {
    try {
      set({ isLoading: true });

      // 1. Fetch live corporate office branches from backend
      try {
        const branches = await attendanceApi.getBranches();
        if (branches && branches.length > 0) {
          const mappedOffices: OfficeLocation[] = branches.map((b) => ({
            name: b.name,
            latitude: typeof b.latitude === "string" ? parseFloat(b.latitude) : b.latitude,
            longitude: typeof b.longitude === "string" ? parseFloat(b.longitude) : b.longitude,
            radiusMeters: b.radiusMeters || 250,
          }));
          set({ offices: mappedOffices });
        }
      } catch {}

      // 2. Fetch live attendance summary and today's status
      try {
        await get().fetchSummary();
      } catch {}

      set({ isLoading: false });
    } catch {
      set({ isLoading: false });
    }
  },

  punchToggle: async () => {
    const { isCheckedIn, isCompletedToday, offices } = get();
    if (isCompletedToday) return;

    set({ isLocating: true, error: null });

    let locInfo: PunchLocationInfo = DEFAULT_VERIFIED_LOCATION;
    let locError: string | undefined;
    try {
      const locResult = await acquirePunchLocation(offices);
      locError = locResult.error;
      locInfo = {
        locationLabel: locResult.locationLabel,
        address: locResult.streetAddress,
        isMocked: locResult.isMocked,
        verificationStatus: locResult.verificationStatus,
        distanceMeters: locResult.geofence?.distanceMeters ?? null,
        formattedDistance: locResult.geofence?.formattedDistance ?? null,
        coords: locResult.coords,
      };
    } catch (err: any) {
      locError = err?.message || "Failed to acquire GPS location.";
    } finally {
      set({ isLocating: false, lastLocation: locInfo });
    }

    if (!locInfo.coords) {
      set({
        error: locError || "Unable to acquire GPS location. Please enable Location services and try again.",
      });
      return;
    }

    // Block Mock Location / Fake GPS and log to server audit
    if (locInfo.isMocked) {
      const coords = locInfo.coords || { latitude: 0, longitude: 0 };
      try {
        if (isCheckedIn) {
          await attendanceApi.checkOut({
            latitude: coords.latitude,
            longitude: coords.longitude,
            isMockLocation: true,
          });
        } else {
          await attendanceApi.checkIn({
            latitude: coords.latitude,
            longitude: coords.longitude,
            isMockLocation: true,
          });
        }
      } catch {}
      set({
        error: "Mock Location / Fake GPS detected. Punch blocked and incident logged.",
      });
      return;
    }

    const now = new Date().toLocaleTimeString();
    const isInsideOffice = locInfo.verificationStatus === "verified";

    if (isCheckedIn) {
      // Attempting check-out
      if (!isInsideOffice) {
        const nearestName = locInfo.locationLabel;
        const distStr = locInfo.formattedDistance ? `(${locInfo.formattedDistance} away)` : "";
        set({
          punchModal: {
            type: "remote_request",
            actionType: "check_out",
            time: now,
            isEarlyDeparture: checkIsEarlyDeparture(now),
            title: "Outside Office Range 📍",
            message: `You are not within range of any office (Nearest: ${nearestName} ${distStr}). Would you like to request a remote check-out?`,
            location: locInfo,
          },
        });
      } else {
        const isEarly = checkIsEarlyDeparture(now);
        set({
          punchModal: {
            type: isEarly ? "check_out_warning" : "check_out_confirmed",
            actionType: "check_out",
            time: now,
            isEarlyDeparture: isEarly,
            title: isEarly ? "Heading Out Early? 👋" : "Great Work Today! 🌙",
            message: isEarly
              ? "Great effort today! Take care, get some well-deserved rest, and enjoy your evening."
              : "You've wrapped up for the day. Time to rest, recharge, and enjoy your evening!",
            location: locInfo,
          },
        });
      }
    } else {
      // Attempting check-in
      const coords = locInfo.coords;
      try {
        const res = await attendanceApi.checkIn({
          latitude: coords.latitude,
          longitude: coords.longitude,
          accuracy: 10,
        });

        const prompt = res as CheckInPromptResponseDto;
        if (prompt.requiresRemoteConfirmation) {
          const nearestName = prompt.nearestBranchName || locInfo.locationLabel;
          const distStr = prompt.distanceMeters ? `(${Math.round(prompt.distanceMeters)}m away)` : "";
          set({
            punchModal: {
              type: "remote_request",
              actionType: "check_in",
              time: now,
              isLate: checkIsLate(now),
              title: "Outside Office Range 📍",
              message:
                prompt.message ||
                `You are not within range of any office (Nearest: ${nearestName} ${distStr}). Would you like to request a remote check-in?`,
              location: locInfo,
            },
          });
          return;
        }

        const record = res as AttendanceRecordDto;
        set({
          isCheckedIn: true,
          checkInTime: record.checkInTime || now,
          checkOutTime: null,
          isLate: record.isLateCheckIn ?? checkIsLate(record.checkInTime || now),
          isCompletedToday: false,
          punchModal: null,
          punchSuccess: {
            type: "check_in",
            time: record.checkInTime || now,
            locationLabel: locInfo.locationLabel,
          },
        });
        await get().fetchSummary();
      } catch (err: any) {
        set({ error: err?.response?.data?.message || err?.message || "Check-in failed" });
        await get().fetchSummary();
      }
    }
  },

  confirmCheckOut: async (notes?: string) => {
    const { lastLocation } = get();
    const now = new Date().toLocaleTimeString();
    try {
      const coords = lastLocation?.coords || { latitude: 16.8236, longitude: 96.1309 };
      const res = await attendanceApi.checkOut({
        latitude: coords.latitude,
        longitude: coords.longitude,
        notes,
      });

      const record = res as AttendanceRecordDto;
      set({
        isCheckedIn: false,
        checkOutTime: record.checkOutTime || now,
        isCompletedToday: true,
        punchModal: null,
        punchSuccess: {
          type: "check_out",
          time: record.checkOutTime || now,
          locationLabel: lastLocation?.locationLabel,
        },
      });
      await get().fetchSummary();
    } catch (err: any) {
      set({
        error: err?.response?.data?.message || err?.message || "Check-out failed",
        punchModal: null,
      });
      await get().fetchSummary();
    }
  },

  confirmRemotePunch: async (actionType: "check_in" | "check_out", reason?: string) => {
    const { lastLocation } = get();
    const now = new Date().toLocaleTimeString();
    const coords = lastLocation?.coords || { latitude: 16.8236, longitude: 96.1309 };

    const remoteLocInfo: PunchLocationInfo = {
      ...(lastLocation || DEFAULT_VERIFIED_LOCATION),
      verificationStatus: "remote",
      locationLabel: lastLocation?.locationLabel
        ? `Remote (${lastLocation.locationLabel})`
        : "Off-Site (Remote)",
    };

    if (actionType === "check_in") {
      try {
        const res = await attendanceApi.checkIn({
          latitude: coords.latitude,
          longitude: coords.longitude,
          address: lastLocation?.address,
          isRemoteConfirmed: true,
          remoteReason: reason || "Outsite Duty",
        });
        const record = res as AttendanceRecordDto;
        set({
          isCheckedIn: true,
          checkInTime: record.checkInTime || now,
          checkOutTime: null,
          isLate: record.isLateCheckIn ?? checkIsLate(record.checkInTime || now),
          isCompletedToday: false,
          lastLocation: remoteLocInfo,
          punchModal: null,
          punchSuccess: {
            type: "check_in",
            time: record.checkInTime || now,
            locationLabel: remoteLocInfo.locationLabel,
          },
        });
        await get().fetchSummary();
      } catch (err: any) {
        set({
          error: err?.response?.data?.message || err?.message || "Check-in failed",
          punchModal: null,
        });
        await get().fetchSummary();
      }
    } else {
      try {
        const res = await attendanceApi.checkOut({
          latitude: coords.latitude,
          longitude: coords.longitude,
          address: lastLocation?.address,
          isRemoteConfirmed: true,
          remoteReason: reason || "Outsite Duty",
        });
        const record = res as AttendanceRecordDto;
        set({
          isCheckedIn: false,
          checkOutTime: record.checkOutTime || now,
          isCompletedToday: true,
          lastLocation: remoteLocInfo,
          punchModal: null,
          punchSuccess: {
            type: "check_out",
            time: record.checkOutTime || now,
            locationLabel: remoteLocInfo.locationLabel,
          },
        });
        await get().fetchSummary();
      } catch (err: any) {
        set({
          error: err?.response?.data?.message || err?.message || "Check-out failed",
          punchModal: null,
        });
        await get().fetchSummary();
      }
    }
  },
}));
