import React, { useState, useEffect, useMemo } from "react";
import { View, Text, Pressable, TextInput, Image, RefreshControl, ScrollView } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Animated, {
  useSharedValue,
  useAnimatedScrollHandler,
} from "react-native-reanimated";
import {
  Search,
  Check,
  X,
  Users,
  ChevronRight,
} from "lucide-react-native";

import {
  useAuthStore,
  useLeaveStore,
  useEmployeeStore,
  useToastStore,
} from "../../stores";
import { JuniorLeave, TeamMemberPresence } from "../../types/home";
import { CollapsibleHeader } from "../../components/common/CollapsibleHeader";
import { ApiErrorView } from "../../components/common/ApiErrorView";
import { TeamRosterSkeleton } from "../../components/common/SkeletonLoader";
import { LeaveReviewSheet } from "../../components/team/LeaveReviewSheet";
import { ColleagueProfileSheet } from "../../components/team/ColleagueProfileSheet";

export default function TeamScreen() {
  const { role, isAuthenticated, user } = useAuthStore();
  const { showToast } = useToastStore();
  const isManager = role === "Manager";

  const { juniorLeaves, decideLeave, fetchPendingApprovals } = useLeaveStore();
  const {
    teamRoster,
    fetchDirectory,
    isLoading: isRosterLoading,
    error: employeeError,
  } = useEmployeeStore();

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedDepartment, setSelectedDepartment] = useState<string>("All");
  const [selectedBranch, setSelectedBranch] = useState<string>("All");
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!isAuthenticated || user?.mustChangePassword) return;
    fetchDirectory();
    if (isManager) {
      fetchPendingApprovals();
    }
  }, [
    isAuthenticated,
    user?.mustChangePassword,
    isManager,
    fetchPendingApprovals,
    fetchDirectory,
  ]);

  // Selected leave request for Bottom Sheet modal review (manager only)
  const [activeReviewLeave, setActiveReviewLeave] = useState<JuniorLeave | null>(
    null,
  );

  // Member profile view modal (only accessible to Manager)
  const [viewingProfileMember, setViewingProfileMember] =
    useState<TeamMemberPresence | null>(null);

  const scrollY = useSharedValue(0);

  const scrollHandler = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.value = event.contentOffset.y;
    },
  });

  const onRefresh = () => {
    setRefreshing(true);
    const promises: Promise<any>[] = [fetchDirectory(searchQuery)];
    if (isManager) {
      promises.push(fetchPendingApprovals());
    }
    Promise.all(promises).finally(() => setRefreshing(false));
  };

  const handleSearchChange = (text: string) => {
    setSearchQuery(text);
    fetchDirectory(text);
  };

  const departments = useMemo(() => {
    const set = new Set<string>();
    teamRoster.forEach((m) => {
      if (m.department) set.add(m.department);
    });
    return ["All", ...Array.from(set).sort()];
  }, [teamRoster]);

  const branches = useMemo(() => {
    const set = new Set<string>();
    teamRoster.forEach((m) => {
      if (m.branchName) set.add(m.branchName);
    });
    return ["All", ...Array.from(set).sort()];
  }, [teamRoster]);

  // Filter live database roster
  const filteredTeam = teamRoster.filter((member) => {
    if (selectedDepartment !== "All" && member.department !== selectedDepartment) {
      return false;
    }
    if (selectedBranch !== "All" && member.branchName !== selectedBranch) {
      return false;
    }
    const q = searchQuery.toLowerCase().trim();
    if (!q) return true;
    return (
      member.name.toLowerCase().includes(q) ||
      member.role.toLowerCase().includes(q) ||
      member.department.toLowerCase().includes(q) ||
      (member.email?.toLowerCase().includes(q) ?? false) ||
      (member.phone?.toLowerCase().includes(q) ?? false)
    );
  });

  // Tap handler: progressive disclosure via bottom sheet on demand
  const handleMemberPress = (member: TeamMemberPresence) => {
    if (isManager) {
      const activeLeave = juniorLeaves.find(
        (jl) => jl.name.toLowerCase() === member.name.toLowerCase(),
      );

      if (activeLeave?.status === "Pending") {
        setActiveReviewLeave(activeLeave);
        return;
      }
    }
    setViewingProfileMember(member);
  };

  const handleApprove = async (id: string) => {
    const success = await decideLeave(id, "Approved");
    if (success) {
      showToast("Leave request approved successfully", "success");
      setActiveReviewLeave(null);
    } else {
      const err = useLeaveStore.getState().error;
      showToast(err || "Failed to approve leave request", "warning");
    }
  };

  const handleConfirmDecline = async (id: string, reason: string) => {
    const success = await decideLeave(id, "Declined", reason);
    if (success) {
      showToast("Leave request declined", "info");
      setActiveReviewLeave(null);
    } else {
      const err = useLeaveStore.getState().error;
      showToast(err || "Failed to decline leave request", "warning");
    }
  };

  if (employeeError && teamRoster.length === 0 && !isRosterLoading) {
    return (
      <SafeAreaView edges={["top"]} className="flex-1 bg-surface-background">
        <CollapsibleHeader
          title="Team"
          subtitle="Live presence, colleagues & authorizations"
          scrollY={scrollY}
        />
        <ApiErrorView
          title="Unable to Load Team Directory"
          message={employeeError}
          onRetry={() => fetchDirectory()}
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView edges={["top"]} className="flex-1 bg-surface-background">
      {/* 1. ANIMATED COLLAPSIBLE HEADER */}
      <CollapsibleHeader
        title="Team"
        subtitle="Live presence, colleagues & authorizations"
        scrollY={scrollY}
      />

      {/* 2. SCROLLABLE BODY */}
      <Animated.ScrollView
        onScroll={scrollHandler}
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
        }
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 8,
          paddingBottom: 110,
          gap: 16,
        }}
      >
        {/* Search Bar */}
        <View className="flex-row items-center px-4 py-3 rounded-2xl bg-white border border-[#E2E5E9] gap-2.5 shadow-sm shadow-slate-900/5">
          <Search size={16} color="#475569" />
          <TextInput
            value={searchQuery}
            onChangeText={handleSearchChange}
            placeholder="Search colleagues by name, role, department..."
            placeholderTextColor="#94A3B8"
            className="flex-1 text-sm text-[#0F172A] p-0"
          />
          {searchQuery.length > 0 && (
            <Pressable onPress={() => handleSearchChange("")} hitSlop={6}>
              <X size={15} color="#94A3B8" />
            </Pressable>
          )}
        </View>

        {/* Department & Branch Filter Chips */}
        {(departments.length > 1 || branches.length > 1) && (
          <View className="gap-2">
            {departments.length > 1 && (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 8 }}
              >
                {departments.map((dept) => {
                  const active = selectedDepartment === dept;
                  return (
                    <Pressable
                      key={`dept-${dept}`}
                      onPress={() => setSelectedDepartment(dept)}
                      className={`px-3 py-1.5 rounded-full border ${
                        active
                          ? "bg-brand-primary border-brand-primary"
                          : "bg-white border-[#E2E5E9]"
                      }`}
                    >
                      <Text
                        className={`text-xs font-semibold ${
                          active ? "text-white" : "text-[#475569]"
                        }`}
                      >
                        {dept === "All" ? "All Depts" : dept}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}

            {branches.length > 1 && (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 8 }}
              >
                {branches.map((br) => {
                  const active = selectedBranch === br;
                  return (
                    <Pressable
                      key={`branch-${br}`}
                      onPress={() => setSelectedBranch(br)}
                      className={`px-3 py-1.5 rounded-full border ${
                        active
                          ? "bg-slate-800 border-slate-800"
                          : "bg-white border-[#E2E5E9]"
                      }`}
                    >
                      <Text
                        className={`text-xs font-semibold ${
                          active ? "text-white" : "text-[#475569]"
                        }`}
                      >
                        {br === "All" ? "All Branches" : br}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
          </View>
        )}

        {/* SINGLE UNIFIED TEAM ROSTER CONTAINER */}
        {isRosterLoading && teamRoster.length === 0 ? (
          <TeamRosterSkeleton />
        ) : (
          <View className="bg-white border border-[#E2E5E9] rounded-3xl p-5 shadow-sm shadow-slate-900/5 gap-3.5">
            {/* Header */}
            <View className="flex-row items-center justify-between pb-3 border-b border-[#EEF2F6]">
              <View className="flex-row items-center gap-2">
                <Users size={16} color="#475569" />
                <Text className="text-xs font-bold text-[#475569] uppercase tracking-wider">
                  Team Roster ({filteredTeam.length})
                </Text>
              </View>

              {isManager && (
                <Text className="text-[11px] font-medium text-[#94A3B8]">
                  Tap for details
                </Text>
              )}
            </View>

            {filteredTeam.length === 0 ? (
              <View className="py-10 items-center justify-center gap-1.5">
                <Text className="text-sm font-bold text-slate-800 text-center">
                  No colleagues found
                </Text>
                <Text className="text-xs text-slate-500 text-center max-w-[240px]">
                  {searchQuery.trim()
                    ? `No team members match "${searchQuery}". Try a different name or department.`
                    : "Your team directory is currently empty."}
                </Text>
              </View>
            ) : (
              filteredTeam.map((member, index) => {
            const initials = member.name
              .split(" ")
              .map((n) => n[0])
              .join("")
              .slice(0, 2)
              .toUpperCase();

            const isArrived = member.status === "arrived";
            const isRemote = member.status === "remote";
            const isOnLeave = member.status === "on_leave";

            // Check if member has pending leave
            const activeLeave = juniorLeaves.find(
              (jl) => jl.name.toLowerCase() === member.name.toLowerCase(),
            );
            const hasPendingLeave = activeLeave?.status === "Pending";

            // Clean, scan-friendly row content
            const rowContent = (
              <View className="flex-row items-center justify-between gap-3">
                {/* Left: Avatar with demo picture & subtle indicator dot if leave requested */}
                <View className="flex-row items-center gap-3.5 flex-1 min-w-0">
                  <View className="relative shrink-0">
                    {/* Inner circular avatar (overflow-hidden to clip image) */}
                    <View className="w-11 h-11 rounded-full bg-slate-100 overflow-hidden border border-slate-200/90 shadow-xs">
                      {member.avatarUrl ? (
                        <Image
                          source={{ uri: member.avatarUrl }}
                          className="w-full h-full"
                          resizeMode="cover"
                        />
                      ) : (
                        <View className="w-full h-full bg-brand-primary items-center justify-center">
                          <Text className="text-sm font-bold text-brand-on-primary tracking-wider">
                            {initials}
                          </Text>
                        </View>
                      )}
                    </View>

                    {/* Unclipped notification dot floating cleanly above avatar */}
                    {isManager && hasPendingLeave && (
                      <View className="w-3.5 h-3.5 rounded-full bg-accent-sunshine border-2 border-white absolute -top-0.5 -right-0.5 z-20 shadow-xs" />
                    )}
                  </View>

                  <View className="flex-1 min-w-0 justify-center">
                    <View className="flex-row items-center gap-2">
                      <Text
                        numberOfLines={1}
                        className="text-[15px] font-bold text-[#0F172A] tracking-tight"
                      >
                        {member.name}
                      </Text>
                      {/* Typographic indicator if leave requested (manager only, no badge box) */}
                      {isManager && hasPendingLeave && (
                        <Text className="text-xs font-extrabold text-accent-sunshine-dark">
                          · Leave req
                        </Text>
                      )}
                    </View>
                    <Text
                      numberOfLines={1}
                      className="text-xs text-[#475569] font-medium mt-0.5"
                    >
                      {member.role} · {member.department}
                    </Text>
                    {(member.email || member.phone) && (
                      <Text
                        numberOfLines={1}
                        className="text-[11px] text-[#64748B] mt-0.5"
                      >
                        {[member.phone, member.email].filter(Boolean).join(" · ")}
                      </Text>
                    )}
                  </View>
                </View>

                {/* Right: Typographic Presence Status */}
                <View className="items-end justify-center min-w-[75px]">
                  {isArrived && (
                    <>
                      <Text className="text-sm font-bold text-[#0F172A] font-mono">
                        {member.arrivalTime}
                      </Text>
                      <Text className="text-xs text-[#475569] font-medium mt-0.5">
                        In office
                      </Text>
                    </>
                  )}

                  {isOnLeave && (
                    <>
                      <Text className="text-sm font-bold text-rose-600">
                        On leave
                      </Text>
                      {member.leaveDetails && (
                        <Text className="text-xs text-[#475569] font-medium mt-0.5">
                          Until {member.leaveDetails.until}
                        </Text>
                      )}
                    </>
                  )}

                  {isRemote && (
                    <>
                      <Text className="text-sm font-bold text-[#475569]">
                        Remote
                      </Text>
                      {member.arrivalTime && (
                        <Text className="text-xs text-[#475569] font-mono mt-0.5">
                          Active {member.arrivalTime}
                        </Text>
                      )}
                    </>
                  )}

                  {!isArrived && !isOnLeave && !isRemote && (
                    <Text className="text-xs text-[#94A3B8] font-medium">
                      Expected
                    </Text>
                  )}
                </View>

                {/* Navigation Chevron */}
                <ChevronRight size={14} color="#94A3B8" />
              </View>
            );

            return (
              <View
                key={member.id}
                className={`py-3.5 ${
                  index > 0 ? "border-t border-[#EEF2F6]" : ""
                } gap-1.5`}
              >
                {/* Tap row to open details sheet */}
                <Pressable
                  onPress={() => handleMemberPress(member)}
                  hitSlop={6}
                  style={({ pressed }) => ({
                    opacity: pressed ? 0.75 : 1,
                  })}
                >
                  {rowContent}
                </Pressable>

                {/* Logged Receipt if already decided (Manager only) */}
                {isManager && activeLeave && activeLeave.status !== "Pending" && (
                  <View className="pl-[58px] pt-0.5 flex-row items-center gap-1.5">
                    {activeLeave.status === "Approved" ? (
                      <Check size={12} color="#059669" />
                    ) : (
                      <X size={12} color="#DC2626" />
                    )}
                    <Text
                      numberOfLines={1}
                      className={`text-[11px] font-semibold ${
                        activeLeave.status === "Approved"
                          ? "text-emerald-700"
                          : "text-rose-700"
                      }`}
                    >
                      {activeLeave.status === "Approved"
                        ? `Approved (${activeLeave.days}d ${activeLeave.leaveType})`
                        : `Declined: ${activeLeave.managerComment || "Schedule conflict"}`}
                    </Text>
                  </View>
                )}
              </View>
            );
          })
        )}
        </View>
      )}
      </Animated.ScrollView>

      {/* 3. MANAGER LEAVE REVIEW & DECLINE SHEET */}
      <LeaveReviewSheet
        visible={!!activeReviewLeave && isManager}
        leave={activeReviewLeave}
        onClose={() => {
          setActiveReviewLeave(null);
        }}
        onApprove={handleApprove}
        onDecline={handleConfirmDecline}
      />

      {/* 4. COLLEAGUE QUICK PROFILE SHEET */}
      <ColleagueProfileSheet
        visible={!!viewingProfileMember}
        member={viewingProfileMember}
        onClose={() => setViewingProfileMember(null)}
      />
    </SafeAreaView>
  );
}
