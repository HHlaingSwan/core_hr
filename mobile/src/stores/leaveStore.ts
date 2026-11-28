import { create } from "zustand";
import { JuniorLeave } from "../types/home";
import {
  LeaveBalanceDto,
  LeaveRequestDto,
  LeaveType,
} from "../types/leave";
import { leavesApi } from "../api/leavesApi";

export interface LeaveBalances {
  annual: { left: number; total: number };
  sick: { left: number; total: number };
  casual: { left: number; total: number };
  unpaid: { left: number; total: number };
  parental?: { left: number; total: number };
}

function mapRawBalancesToLegacy(raw: LeaveBalanceDto[]): LeaveBalances {
  const result: LeaveBalances = {
    annual: { left: 0, total: 0 },
    sick: { left: 0, total: 0 },
    casual: { left: 0, total: 0 },
    unpaid: { left: 0, total: 0 },
    parental: { left: 0, total: 0 },
  };

  for (const b of raw) {
    const typeLower = b.leaveType.toLowerCase();
    if (typeLower === "annual") {
      result.annual = { left: b.availableDays, total: b.allocatedDays };
    } else if (typeLower === "sick") {
      result.sick = { left: b.availableDays, total: b.allocatedDays };
    } else if (typeLower === "casual") {
      result.casual = { left: b.availableDays, total: b.allocatedDays };
    } else if (typeLower === "unpaid") {
      result.unpaid = { left: b.availableDays, total: b.allocatedDays };
    } else if (
      typeLower === "maternity" ||
      typeLower === "paternity" ||
      typeLower === "parental"
    ) {
      result.parental = { left: b.availableDays, total: b.allocatedDays };
    }
  }

  return result;
}

interface LeaveState {
  juniorLeaves: JuniorLeave[];
  rawBalances: LeaveBalanceDto[];
  accruedBalances: LeaveBalances;
  myRequests: LeaveRequestDto[];
  isLoading: boolean;
  error: string | null;

  initializeLeaves: () => Promise<void>;
  fetchBalances: () => Promise<void>;
  fetchMyRequests: () => Promise<void>;
  fetchPendingApprovals: () => Promise<void>;

  decideLeave: (
    id: string,
    decision: "Approved" | "Declined",
    comment?: string,
    decidedBy?: string,
    decidedByRole?: string,
    version?: number,
  ) => Promise<boolean>;

  submitLeaveRequest: (data: {
    leaveType: LeaveType;
    startDate: string;
    endDate: string;
    daysCount: number;
    reason: string;
    isHalfDay?: boolean;
    halfDayPeriod?: "Morning" | "Afternoon";
    attachmentUrl?: string;
  }) => Promise<boolean>;
}

export const useLeaveStore = create<LeaveState>((set, get) => ({
  juniorLeaves: [],
  rawBalances: [],
  accruedBalances: {
    annual: { left: 0, total: 0 },
    sick: { left: 0, total: 0 },
    casual: { left: 0, total: 0 },
    unpaid: { left: 0, total: 0 },
    parental: { left: 0, total: 0 },
  },
  myRequests: [],
  isLoading: false,
  error: null,

  fetchBalances: async () => {
    try {
      const rawBalances = await leavesApi.getBalances();
      if (rawBalances && Array.isArray(rawBalances)) {
        set({
          rawBalances,
          accruedBalances: mapRawBalancesToLegacy(rawBalances),
        });
      }
    } catch (err: any) {
      set({ error: err?.message || "Failed to load leave balances" });
    }
  },

  fetchMyRequests: async () => {
    try {
      const myRequests = await leavesApi.getMyRequests();
      if (myRequests && Array.isArray(myRequests)) {
        set({ myRequests });
      }
    } catch (err: any) {
      set({ error: err?.message || "Failed to load leave requests" });
    }
  },

  fetchPendingApprovals: async () => {
    try {
      const pendingList = await leavesApi.getPendingApprovals();
      if (pendingList && Array.isArray(pendingList)) {
        const mappedJunior: JuniorLeave[] = pendingList.map((p) => ({
          id: p.id,
          name: p.employeeName || "Colleague",
          role: "Team Member",
          department: (p as any).department || "Engineering",
          leaveType: p.leaveType,
          startDate: p.startDate,
          endDate: p.endDate,
          days: p.daysCount,
          remainingBalance: (p as any).remainingBalance ?? null,
          reason: p.reason,
          status:
            p.status === "Approved"
              ? "Approved"
              : p.status === "Rejected"
                ? "Declined"
                : "Pending",
          managerComment: p.managerComment,
          avatarUrl: undefined,
        }));
        set({ juniorLeaves: mappedJunior });
      }
    } catch {}
  },

  initializeLeaves: async () => {
    try {
      set({ isLoading: true });
      await Promise.all([
        get().fetchBalances(),
        get().fetchMyRequests(),
        get().fetchPendingApprovals(),
      ]);
      set({ isLoading: false });
    } catch {
      set({ isLoading: false });
    }
  },

  decideLeave: async (
    id: string,
    decision: "Approved" | "Declined",
    comment?: string,
    decidedBy = "Line Manager",
    decidedByRole = "Manager",
    version?: number,
  ) => {
    try {
      set({ isLoading: true, error: null });
      const action = decision === "Approved" ? "Approve" : "Reject";
      await leavesApi.reviewRequest({
        id,
        action,
        comment,
        version,
      });

      const now = new Date();
      const dateStr = now.toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
      const timeStr = now.toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
      });
      const decidedAt = `${dateStr}, ${timeStr}`;

      set((state) => ({
        juniorLeaves: state.juniorLeaves.map((item) =>
          item.id === id
            ? {
                ...item,
                status: decision,
                managerComment: comment,
                decidedBy,
                decidedByRole,
                decidedAt,
              }
            : item,
        ),
        isLoading: false,
      }));

      // Background re-fetch of pending approvals
      get().fetchPendingApprovals();
      return true;
    } catch (err: any) {
      set({
        isLoading: false,
        error:
          err?.response?.data?.message ||
          err?.message ||
          "Failed to review leave request",
      });
      return false;
    }
  },

  submitLeaveRequest: async (data) => {
    try {
      set({ isLoading: true, error: null });
      const newRequest = await leavesApi.createRequest({
        leaveType: data.leaveType,
        startDate: data.startDate,
        endDate: data.endDate,
        isHalfDay: data.isHalfDay ?? false,
        halfDayPeriod: data.halfDayPeriod,
        reason: data.reason,
        attachmentUrl: data.attachmentUrl,
      });

      set((state) => ({
        myRequests: [newRequest, ...state.myRequests],
        isLoading: false,
      }));

      // Refresh balances and requests from server
      get().fetchBalances();
      get().fetchMyRequests();
      return true;
    } catch (err: any) {
      set({
        isLoading: false,
        error:
          err?.response?.data?.message ||
          err?.message ||
          "Failed to submit leave request",
      });
      return false;
    }
  },
}));
