import React, { useState, useEffect } from "react";
import { RefreshControl } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Animated, {
  useSharedValue,
  useAnimatedScrollHandler,
} from "react-native-reanimated";

import { ThemeConfig } from "../../constants/theme";
import {
  useAuthStore,
  useAttendanceStore,
  useAnnouncementStore,
} from "../../stores";
import { DailyCommandCenter } from "../../components/home/DailyCommandCenter";
import { AnnouncementsSection } from "../../components/home/AnnouncementsSection";
import { PunchSuccessModal } from "../../components/home/PunchSuccessModal";
import { CollapsibleHeader } from "../../components/common/CollapsibleHeader";

export default function HomeScreen() {
  const { user, isAuthenticated } = useAuthStore();
  const { initializeAttendance, tickClock } = useAttendanceStore();
  const { fetchAnnouncements } = useAnnouncementStore();


  const [refreshing, setRefreshing] = useState(false);

  // Scroll position shared value for Reanimated 60-120fps animations
  const scrollY = useSharedValue(0);

  const scrollHandler = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.value = event.contentOffset.y;
    },
  });

  // Start real-time second tick
  useEffect(() => {
    const timer = setInterval(() => {
      tickClock();
    }, 1000);
    return () => clearInterval(timer);
  }, [tickClock]);

  // Fetch attendance and announcements strictly after authenticated session is established
  useEffect(() => {
    if (!isAuthenticated || user?.mustChangePassword) return;
    initializeAttendance();
    fetchAnnouncements();
  }, [
    isAuthenticated,
    user?.mustChangePassword,
    initializeAttendance,
    fetchAnnouncements,
  ]);

  const onRefresh = () => {
    setRefreshing(true);
    Promise.all([initializeAttendance(), fetchAnnouncements()]).finally(() => {
      setTimeout(() => setRefreshing(false), 500);
    });
  };

  return (
    <SafeAreaView edges={["top"]} className="flex-1 bg-surface-background">
      {/* 1. ANIMATED COLLAPSIBLE HEADER */}
      <CollapsibleHeader
        title={user?.fullName || ""}
        subtitle={user?.designation}
        scrollY={scrollY}
      />

      {/* 2. SCROLLABLE BODY CONTENT */}
      <Animated.ScrollView
        onScroll={scrollHandler}
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 8,
          paddingBottom: 110,
          gap: 18,
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={ThemeConfig.brand.primary}
          />
        }
      >
        {/* UNIFIED DAILY COMMAND CENTER (Calendar, Shifts & Attendance) */}
        <DailyCommandCenter />

        {/* CORPORATE BULLETINS & OFFICIAL MEMOS */}
        <AnnouncementsSection />
      </Animated.ScrollView>

      {/* PUNCH IN / OUT CELEBRATION MODAL */}
      <PunchSuccessModal />
    </SafeAreaView>
  );
}
