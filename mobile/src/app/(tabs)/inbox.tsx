import React, { useState, useEffect, useCallback } from "react";
import { View, Text, Pressable, RefreshControl, TextInput } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import Animated, {
  useSharedValue,
  useAnimatedScrollHandler,
} from "react-native-reanimated";
import {
  CalendarDays,
  Wallet,
  Clock,
  Megaphone,
  ChevronRight,
  ArrowUpRight,
  Search,
  X,
} from "lucide-react-native";

import {
  useAuthStore,
  useLeaveStore,
  useAnnouncementStore,
  useToastStore,
} from "../../stores";
import { notificationsApi, NotificationDto } from "../../api/notificationsApi";
import { attendanceApi } from "../../api/attendanceApi";
import { ThemeConfig } from "../../constants/theme";
import { CollapsibleHeader } from "../../components/common/CollapsibleHeader";
import { LeaveReviewSheet } from "../../components/team/LeaveReviewSheet";
import { AnnouncementReaderSheet } from "../../components/home/AnnouncementReaderSheet";
import { LeaveRequestDetailSheet } from "../../components/home/leaves/LeaveRequestDetailSheet";
import { SwipeableActionCard } from "../../components/common/SwipeableActionCard";
import { InboxSkeleton } from "../../components/common/SkeletonLoader";
import type { JuniorLeave, Announcement } from "../../types/home";
import type { LeaveRequestDto } from "../../types/leave";

interface NotificationItem {
  id: string;
  category: "approvals" | "payroll" | "announcements";
  title: string;
  subtitle: string;
  timestamp: string;
  isRead: boolean;
  type:
    | "leave_review"
    | "leave_decision"
    | "payroll_ready"
    | "attendance_summary"
    | "announcement";
  leavePayload?: JuniorLeave;
  leaveRequestPayload?: LeaveRequestDto;
  requestId?: string;
  announcementPayload?: Announcement;
  actionRoute?: string;
  actionLabel?: string;
}

export default function InboxScreen() {
  const router = useRouter();
  const { role, isAuthenticated, user } = useAuthStore();
  const isManager = role === "Manager";
  const { showToast } = useToastStore();

  const {
    juniorLeaves,
    myRequests,
    fetchPendingApprovals,
    fetchMyRequests,
    decideLeave,
    isLoading: isLeavesLoading,
  } = useLeaveStore();

  const {
    announcements,
    fetchAnnouncements,
    acknowledgeAnnouncement,
    isLoading: isAnnouncementsLoading,
  } = useAnnouncementStore();

  const [searchQuery, setSearchQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [selectedReviewLeave, setSelectedReviewLeave] =
    useState<JuniorLeave | null>(null);
  const [isReviewOpen, setIsReviewOpen] = useState(false);
  const [selectedAnnouncement, setSelectedAnnouncement] =
    useState<Announcement | null>(null);
  const [selectedDetailRequest, setSelectedDetailRequest] =
    useState<LeaveRequestDto | null>(null);
  const [isDetailSheetOpen, setIsDetailSheetOpen] = useState(false);
  const [isDetailLoading, setIsDetailLoading] = useState(false);
  const [isOpeningDetail, setIsOpeningDetail] = useState(false);
  const [readNotifIds, setReadNotifIds] = useState<Set<string>>(new Set());
  const [backendNotifications, setBackendNotifications] = useState<NotificationDto[]>([]);
  const [outsitePending, setOutsitePending] = useState<
    Array<{
      id: string;
      employeeName: string;
      date: string;
      locationName: string | null;
      latitude: string | null;
      longitude: string | null;
      note: string | null;
    }>
  >([]);

  const fetchOutsitePending = useCallback(async () => {
    if (!isManager) return;
    try {
      const list = await attendanceApi.getOutsitePending();
      if (Array.isArray(list)) setOutsitePending(list);
    } catch {}
  }, [isManager]);

  const handleOutsiteDecision = async (id: string, status: "approved" | "rejected") => {
    try {
      await attendanceApi.reviewOutsite(id, status);
      setOutsitePending((prev) => prev.filter((item) => item.id !== id));
      showToast(`Outsite duty ${status}`, status === "approved" ? "success" : "info");
    } catch {
      showToast("Failed to update outsite request", "warning");
    }
  };

  const fetchBackendNotifications = useCallback(async () => {
    try {
      const res = await notificationsApi.getNotifications({ limit: 30 });
      if (res && res.notifications) {
        setBackendNotifications(res.notifications);
      }
    } catch {
      // Graceful offline fallback
    }
  }, []);

  useEffect(() => {
    if (!isAuthenticated || user?.mustChangePassword) return;
    let active = true;
    const timer = setTimeout(() => {
      if (!active) return;
      fetchAnnouncements();
      fetchBackendNotifications();
      if (isManager) {
        fetchPendingApprovals();
        fetchOutsitePending();
      } else {
        fetchMyRequests();
      }
    }, 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    isAuthenticated,
    user?.mustChangePassword,
    isManager,
    fetchAnnouncements,
    fetchBackendNotifications,
    fetchPendingApprovals,
    fetchOutsitePending,
    fetchMyRequests,
  ]);

  const scrollY = useSharedValue(0);

  const scrollHandler = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.value = event.contentOffset.y;
    },
  });

  const onRefresh = () => {
    setRefreshing(true);
    const promises: Promise<any>[] = [
      fetchAnnouncements(),
      fetchBackendNotifications(),
    ];
    if (isManager) {
      promises.push(fetchPendingApprovals(), fetchOutsitePending());
    } else {
      promises.push(fetchMyRequests());
    }
    Promise.all(promises).finally(() => setRefreshing(false));
  };

  // 1. Live Pending Approvals for Manager
  const pendingReviews: NotificationItem[] = isManager
    ? juniorLeaves
        .filter((l) => l.status === "Pending")
        .map((l) => ({
          id: `leave-review-${l.id}`,
          category: "approvals" as const,
          title: `Leave Request: ${l.name}`,
          subtitle: `${l.days} days ${l.leaveType} (${l.startDate} – ${l.endDate}) awaiting your review.`,
          timestamp: "Action required",
          isRead: readNotifIds.has(`leave-review-${l.id}`),
          type: "leave_review" as const,
          leavePayload: l,
          actionLabel: "Review Request",
        }))
    : [];

  // 2. Live Employee Leave Updates for Staff
  const employeeLeaveUpdates: NotificationItem[] = !isManager
    ? myRequests.slice(0, 3).map((r) => ({
        id: `my-leave-${r.id}`,
        requestId: r.id,
        leaveRequestPayload: r,
        category: "approvals" as const,
        title: `${r.leaveType} Leave ${r.status}`,
        subtitle:
          r.status === "Approved"
            ? `Your ${r.daysCount}-day ${r.leaveType} leave was approved.`
            : r.status === "Rejected"
              ? `Your ${r.leaveType} leave was declined. ${r.managerComment ? `Note: "${r.managerComment}"` : ""}`
              : `Your ${r.daysCount}-day ${r.leaveType} leave is awaiting lead review.`,
        timestamp: r.appliedOn || "Recent",
        isRead: r.status !== "Pending" || readNotifIds.has(`my-leave-${r.id}`),
        type: "leave_decision" as const,
        actionRoute: "/leaves",
        actionLabel: "View Details",
      }))
    : [];

  // 3. Live Announcements from Backend
  const announcementItems: NotificationItem[] = announcements.map((a) => ({
    id: `announcement-${a.id}`,
    category: "announcements" as const,
    title: a.title,
    subtitle: a.summary || (a.fullBody ? a.fullBody.slice(0, 95) + "..." : "Official company directive"),
    timestamp: a.date || "Directive",
    isRead: a.isRead || readNotifIds.has(`announcement-${a.id}`),
    type: "announcement" as const,
    announcementPayload: a,
    actionLabel: "View Directive",
  }));

  // 4. Payroll Notification (MMK standard)
  const payrollItems: NotificationItem[] = [
    {
      id: "payroll-nov-2026",
      category: "payroll" as const,
      title: "November 2026 Payslip Ready",
      subtitle:
        "Net pay breakdown of 2,850,000 MMK is ready for your review.",
      timestamp: "This month",
      isRead: readNotifIds.has("payroll-nov-2026"),
      type: "payroll_ready" as const,
      actionRoute: "/payroll",
      actionLabel: "View Payslip",
    },
  ];

  const liveBackendItems: NotificationItem[] = backendNotifications.map((n) => {
    const reqId = (n.data as any)?.requestId;
    const matchedRequest = reqId
      ? myRequests.find((r) => r.id === reqId)
      : undefined;
    return {
      id: n.id,
      requestId: reqId,
      leaveRequestPayload: matchedRequest,
      category:
        n.category === "approvals" ||
        n.category === "payroll" ||
        n.category === "announcements"
          ? n.category
          : "approvals",
      title: n.title,
      subtitle: n.body,
      timestamp: n.createdAt
        ? new Date(n.createdAt).toLocaleDateString()
        : "Recent",
      isRead: n.isRead || readNotifIds.has(n.id),
      type:
        (n.data?.type as any) ||
        (n.category === "payroll" ? "payroll_ready" : "leave_decision"),
      actionRoute: n.data?.actionRoute,
      actionLabel: n.data?.actionRoute ? "View Details" : undefined,
    };
  });

  const allNotifications = [
    ...liveBackendItems,
    ...pendingReviews,
    ...employeeLeaveUpdates,
    ...announcementItems,
    ...payrollItems,
  ];

  const unreadCount = allNotifications.filter((n) => !n.isRead).length;

  const handleMarkAllRead = () => {
    const allIds = new Set(allNotifications.map((n) => n.id));
    setReadNotifIds(allIds);
    notificationsApi.markAllAsRead().catch(() => {});
  };

  const handleOpenReview = (leave: JuniorLeave) => {
    setSelectedReviewLeave(leave);
    setIsReviewOpen(true);
  };

  const handleApproveLeave = async (id: string) => {
    const success = await decideLeave(id, "Approved");
    if (success) {
      showToast("Leave request approved successfully", "success");
      setReadNotifIds((prev) => new Set([...prev, `leave-review-${id}`]));
      setIsReviewOpen(false);
    } else {
      const err = useLeaveStore.getState().error;
      showToast(err || "Failed to approve request", "warning");
    }
  };

  const handleDeclineLeave = async (id: string, reason: string) => {
    const success = await decideLeave(id, "Declined", reason);
    if (success) {
      showToast("Leave request declined", "info");
      setReadNotifIds((prev) => new Set([...prev, `leave-review-${id}`]));
      setIsReviewOpen(false);
    } else {
      const err = useLeaveStore.getState().error;
      showToast(err || "Failed to decline request", "warning");
    }
  };

  const handleOpenAnnouncement = (ann: Announcement) => {
    setSelectedAnnouncement(ann);
    acknowledgeAnnouncement(ann.id);
    setReadNotifIds((prev) => new Set([...prev, `announcement-${ann.id}`]));
  };

  const handleOpenLeaveDetail = async (item: NotificationItem) => {
    // Debounce rapid taps to prevent duplicate renders or re-triggering sheet animations
    if (isOpeningDetail) return;
    setIsOpeningDetail(true);
    setTimeout(() => {
      setIsOpeningDetail(false);
    }, 400);

    // Mark notification as read
    if (!item.isRead) {
      setReadNotifIds((prev) => new Set([...prev, item.id]));
      notificationsApi.markAsRead(item.id).catch(() => {});
    }

    // 1. Instant resolution from attached payload (0ms lag)
    if (item.leaveRequestPayload) {
      setSelectedDetailRequest(item.leaveRequestPayload);
      setIsDetailLoading(false);
      setIsDetailSheetOpen(true);
      return;
    }

    // 2. Instant resolution from in-memory store (0ms)
    const targetId =
      item.requestId ||
      (item.id.startsWith("my-leave-")
        ? item.id.replace("my-leave-", "")
        : undefined);

    const existing = targetId
      ? myRequests.find((r) => r.id === targetId)
      : undefined;

    if (existing) {
      setSelectedDetailRequest(existing);
      setIsDetailLoading(false);
      setIsDetailSheetOpen(true);
      return;
    }

    // 3. Fallback: Open sheet immediately with skeleton loader while fetching
    setSelectedDetailRequest(null);
    setIsDetailLoading(true);
    setIsDetailSheetOpen(true);

    try {
      await fetchMyRequests();
      const updated = useLeaveStore.getState().myRequests;
      const found = targetId
        ? updated.find((r) => r.id === targetId)
        : updated[0] || null;

      if (found) {
        setSelectedDetailRequest(found);
      } else {
        showToast("Leave request details not found", "info");
        setIsDetailSheetOpen(false);
      }
    } catch {
      showToast("Failed to fetch leave details", "warning");
      setIsDetailSheetOpen(false);
    } finally {
      setIsDetailLoading(false);
    }
  };

  const handleRouteAction = (route: string) => {
    if (isOpeningDetail) return;
    setIsOpeningDetail(true);
    setTimeout(() => {
      setIsOpeningDetail(false);
    }, 400);
    router.push(route as any);
  };

  const trimmedQuery = searchQuery.trim().toLowerCase();

  const filteredNotifications = allNotifications.filter((item) => {
    if (!trimmedQuery) return true;
    const inTitle = item.title.toLowerCase().includes(trimmedQuery);
    const inSubtitle = item.subtitle.toLowerCase().includes(trimmedQuery);
    const inCategory = item.category.toLowerCase().includes(trimmedQuery);
    const inPayload =
      item.leavePayload &&
      (item.leavePayload.name.toLowerCase().includes(trimmedQuery) ||
        item.leavePayload.department.toLowerCase().includes(trimmedQuery) ||
        item.leavePayload.leaveType.toLowerCase().includes(trimmedQuery) ||
        item.leavePayload.reason.toLowerCase().includes(trimmedQuery));

    return inTitle || inSubtitle || inCategory || inPayload;
  });

  return (
    <SafeAreaView edges={["top"]} className="flex-1 bg-surface-background">
      {/* 1. ANIMATED COLLAPSIBLE HEADER */}
      <CollapsibleHeader
        title="Inbox"
        subtitle="Approvals, announcements & alerts"
        scrollY={scrollY}
        rightElement={
          unreadCount > 0 ? (
            <View className="flex-row items-center gap-2">
              <View className="px-2.5 py-0.5 rounded-full bg-accent-sunshine flex-row items-center gap-1 shadow-2xs">
                <View className="w-1.5 h-1.5 rounded-full bg-accent-sunshine-foreground" />
                <Text className="text-[11px] font-black text-accent-sunshine-foreground">
                  {unreadCount} NEW
                </Text>
              </View>
              <Pressable
                onPress={handleMarkAllRead}
                hitSlop={8}
                className="px-3 py-1.5 rounded-full bg-surface-card border border-surface-border shadow-xs active:bg-slate-100"
                accessibilityRole="button"
                accessibilityLabel="Mark all notifications as read"
              >
                <Text className="text-xs font-bold text-brand-primary">
                  Mark read
                </Text>
              </Pressable>
            </View>
          ) : (
            <View className="flex-row items-center gap-1.5">
              <View className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
              <Text className="text-xs font-bold text-emerald-600">
                All Caught Up
              </Text>
            </View>
          )
        }
      />

      {/* 2. SEARCH BAR */}
      <View className="px-4 pt-1 pb-2">
        <View className="flex-row items-center bg-white border border-[#E2E8F0] rounded-2xl px-3.5 py-2.5 gap-2.5 shadow-xs">
          <Search size={16} color="#94A3B8" strokeWidth={2.2} />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Search approvals, payslips, notices..."
            placeholderTextColor="#94A3B8"
            className="flex-1 text-xs font-semibold text-[#0F172A] p-0"
            returnKeyType="search"
            clearButtonMode="while-editing"
          />
          {searchQuery.length > 0 && (
            <Pressable
              onPress={() => setSearchQuery("")}
              hitSlop={8}
              className="w-5 h-5 rounded-full bg-slate-100 items-center justify-center active:bg-slate-200"
              accessibilityRole="button"
              accessibilityLabel="Clear search text"
            >
              <X size={12} color="#475569" strokeWidth={2.5} />
            </Pressable>
          )}
        </View>
      </View>

      {/* 3. NOTIFICATION LIST BODY */}
      <Animated.ScrollView
        onScroll={scrollHandler}
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 6,
          paddingBottom: 110,
          gap: 12,
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={ThemeConfig.brand.primary}
          />
        }
      >
        {/* Manager Outsite Duty Approvals */}
        {isManager && outsitePending.length > 0 && (
          <View className="bg-white border border-sky-200 rounded-3xl p-4 gap-3 shadow-sm shadow-slate-900/5">
            <Text className="text-xs font-extrabold uppercase tracking-wider text-brand-primary">
              Outsite Duty Approvals ({outsitePending.length})
            </Text>
            {outsitePending.map((item, idx) => (
              <View
                key={item.id}
                className={`gap-2 ${idx > 0 ? "pt-3 border-t border-slate-100" : ""}`}
              >
                <View>
                  <Text className="text-sm font-bold text-[#0F172A]">
                    {item.employeeName} · {item.date}
                  </Text>
                  <Text className="text-xs text-[#475569] mt-0.5">
                    {item.locationName || "Outsite Location"}
                    {item.latitude && item.longitude
                      ? ` (${Number(item.latitude).toFixed(4)}, ${Number(item.longitude).toFixed(4)})`
                      : ""}
                  </Text>
                  {item.note && (
                    <Text className="text-xs text-[#64748B] italic mt-0.5">
                      &quot;{item.note}&quot;
                    </Text>
                  )}
                </View>
                <View className="flex-row gap-2">
                  <Pressable
                    onPress={() => handleOutsiteDecision(item.id, "approved")}
                    className="flex-1 py-2.5 rounded-xl bg-emerald-600 items-center active:opacity-80"
                  >
                    <Text className="text-xs font-bold text-white">Approve</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => handleOutsiteDecision(item.id, "rejected")}
                    className="flex-1 py-2.5 rounded-xl bg-slate-100 border border-slate-200 items-center active:opacity-80"
                  >
                    <Text className="text-xs font-bold text-rose-600">Reject</Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </View>
        )}

        {(isLeavesLoading || isAnnouncementsLoading) && allNotifications.length <= 1 ? (
          <InboxSkeleton />
        ) : filteredNotifications.length === 0 ? (
          <View className="bg-white border border-[#E2E8F0] rounded-3xl p-8 items-center justify-center gap-1.5 shadow-sm shadow-slate-900/5 mt-4">
            <Text className="text-sm font-bold text-[#0F172A] text-center">
              {trimmedQuery
                ? `No notifications matching "${searchQuery}"`
                : "No notifications in inbox"}
            </Text>
            <Text className="text-xs text-[#64748B] text-center max-w-[240px]">
              {trimmedQuery
                ? "Try searching with a different colleague name, keyword, or leave type."
                : "You are all caught up with your updates and approval actions."}
            </Text>
            {trimmedQuery ? (
              <Pressable
                onPress={() => setSearchQuery("")}
                className="mt-2 px-4 py-2 rounded-full bg-[#FFF3EB] border border-[#FFD1B3] active:bg-[#FFE4D1]"
              >
                <Text className="text-xs font-bold text-brand-primary">
                  Clear Search
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          filteredNotifications.map((item) => {
            const isUnread = !item.isRead;

            let IconComp = CalendarDays;
            let iconColor: string = ThemeConfig.brand.primary;
            let iconBg: string = "bg-brand-primary-light";

            if (item.category === "payroll") {
              if (item.type === "payroll_ready") {
                IconComp = Wallet;
                iconColor = "#059669";
                iconBg = "bg-[#ECFDF5]";
              } else {
                IconComp = Clock;
                iconColor = ThemeConfig.brand.primary;
                iconBg = "bg-brand-primary-light";
              }
            } else if (item.category === "announcements") {
              IconComp = Megaphone;
              iconColor = "#7C3AED";
              iconBg = "bg-[#F5F3FF]";
            }

            const isLeaveDecision =
              item.type === "leave_decision" ||
              !!item.leaveRequestPayload ||
              (!!item.requestId && item.category === "approvals") ||
              (item.actionRoute === "/leaves" && !isManager);

            const cardContent = (
              <View
                className={`bg-surface-card border rounded-2xl p-4 shadow-sm shadow-slate-900/5 gap-3 ${
                  isUnread
                    ? "border-brand-primary-light"
                    : "border-surface-border"
                }`}
              >
                {/* Top Row: Icon + Title + Timestamp + Unread Dot */}
                <Pressable
                  disabled={!isLeaveDecision}
                  onPress={
                    isLeaveDecision
                      ? () => handleOpenLeaveDetail(item)
                      : undefined
                  }
                  className="flex-row items-start justify-between"
                >
                  <View className="flex-row items-start gap-3 flex-1 min-w-0 pr-2">
                    <View
                      className={`w-9 h-9 rounded-2xl ${iconBg} items-center justify-center shrink-0 mt-0.5`}
                    >
                      <IconComp
                        size={16}
                        color={iconColor}
                        strokeWidth={2.2}
                      />
                    </View>

                    <View className="flex-1 min-w-0">
                      <View className="flex-row items-center gap-2">
                        <Text
                          numberOfLines={1}
                          className="text-sm font-bold text-[#0F172A] tracking-tight flex-1"
                        >
                          {item.title}
                        </Text>
                      </View>
                      <Text
                        numberOfLines={2}
                        className="text-xs text-[#64748B] leading-5 mt-1"
                      >
                        {item.subtitle}
                      </Text>
                    </View>
                  </View>

                  <View className="items-end gap-1.5 shrink-0">
                    <Text className="text-[11px] font-medium text-[#94A3B8]">
                      {item.timestamp}
                    </Text>
                    {isUnread && (
                      <View className="w-2.5 h-2.5 rounded-full bg-accent-sunshine shadow-xs" />
                    )}
                  </View>
                </Pressable>

                {/* Bottom Action Footer */}
                {item.type === "leave_review" && item.leavePayload ? (
                  <View className="pt-2.5 border-t border-[#EEF2F6] flex-row items-center justify-between">
                    <Text className="text-[11px] font-semibold text-[#64748B]">
                      Swipe right to approve · left to decline
                    </Text>
                    <Pressable
                      onPress={() => handleOpenReview(item.leavePayload!)}
                      hitSlop={6}
                      className="px-3.5 py-1.5 rounded-full bg-brand-primary flex-row items-center gap-1 active:bg-brand-primary-dark"
                    >
                      <Text className="text-xs font-bold text-white">
                        Review
                      </Text>
                      <ArrowUpRight
                        size={12}
                        color="#FFFFFF"
                        strokeWidth={2.4}
                      />
                    </Pressable>
                  </View>
                ) : item.type === "announcement" && item.announcementPayload ? (
                  <View className="pt-2.5 border-t border-[#EEF2F6] flex-row items-center justify-between">
                    <Text className="text-[11px] font-medium text-[#94A3B8]">
                      Official Directive
                    </Text>
                    <Pressable
                      onPress={() =>
                        handleOpenAnnouncement(item.announcementPayload!)
                      }
                      hitSlop={6}
                      className="flex-row items-center gap-1 px-3 py-1 rounded-full bg-purple-50 border border-purple-200 active:bg-purple-100"
                    >
                      <Text className="text-xs font-bold text-purple-700">
                        {item.actionLabel || "View Directive"}
                      </Text>
                      <ChevronRight
                        size={13}
                        color="#7C3AED"
                        strokeWidth={2.2}
                      />
                    </Pressable>
                  </View>
                ) : isLeaveDecision ? (
                  <View className="pt-2.5 border-t border-[#EEF2F6] flex-row items-center justify-between">
                    <Text className="text-[11px] font-medium text-[#94A3B8]">
                      Tap to open details
                    </Text>
                    <Pressable
                      onPress={() => handleOpenLeaveDetail(item)}
                      hitSlop={6}
                      className="flex-row items-center gap-1 px-3 py-1 rounded-full bg-slate-50 border border-slate-200 active:bg-slate-100"
                    >
                      <Text className="text-xs font-bold text-slate-700">
                        {item.actionLabel || "View Details"}
                      </Text>
                      <ChevronRight
                        size={13}
                        color="#475569"
                        strokeWidth={2.2}
                      />
                    </Pressable>
                  </View>
                ) : item.actionRoute ? (
                  <View className="pt-2.5 border-t border-[#EEF2F6] flex-row items-center justify-between">
                    <Text className="text-[11px] font-medium text-[#94A3B8]">
                      Tap to open details
                    </Text>
                    <Pressable
                      onPress={() => handleRouteAction(item.actionRoute!)}
                      hitSlop={6}
                      className="flex-row items-center gap-1 px-3 py-1 rounded-full bg-slate-50 border border-slate-200 active:bg-slate-100"
                    >
                      <Text className="text-xs font-bold text-slate-700">
                        {item.actionLabel || "View Details"}
                      </Text>
                      <ChevronRight
                        size={13}
                        color="#475569"
                        strokeWidth={2.2}
                      />
                    </Pressable>
                  </View>
                ) : null}
              </View>
            );

            if (item.type === "leave_review" && item.leavePayload) {
              return (
                <SwipeableActionCard
                  key={item.id}
                  onSwipeRight={() =>
                    handleApproveLeave(item.leavePayload!.id)
                  }
                  rightLabel="Approve"
                  onSwipeLeft={() =>
                    handleDeclineLeave(
                      item.leavePayload!.id,
                      "Declined via quick swipe",
                    )
                  }
                  leftLabel="Decline"
                >
                  {cardContent}
                </SwipeableActionCard>
              );
            }

            return <View key={item.id}>{cardContent}</View>;
          })
        )}
      </Animated.ScrollView>

      {/* 4. LEAVE REVIEW BOTTOM SHEET MODAL */}
      <LeaveReviewSheet
        visible={isReviewOpen}
        leave={selectedReviewLeave}
        onClose={() => setIsReviewOpen(false)}
        onApprove={handleApproveLeave}
        onDecline={handleDeclineLeave}
      />

      {/* 5. ANNOUNCEMENT READER MODAL */}
      <AnnouncementReaderSheet
        announcement={selectedAnnouncement}
        onClose={() => setSelectedAnnouncement(null)}
      />

      {/* 6. LEAVE REQUEST DETAIL SHEET */}
      <LeaveRequestDetailSheet
        visible={isDetailSheetOpen}
        request={selectedDetailRequest}
        isLoading={isDetailLoading}
        onClose={() => {
          setIsDetailSheetOpen(false);
          setSelectedDetailRequest(null);
        }}
      />
    </SafeAreaView>
  );
}
