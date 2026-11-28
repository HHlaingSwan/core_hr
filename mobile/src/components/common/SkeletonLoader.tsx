import React, { useEffect } from "react";
import { View, StyleProp, ViewStyle, StyleSheet, DimensionValue } from "react-native";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withRepeat,
  withSequence,
  withTiming,
  Easing,
} from "react-native-reanimated";

export interface SkeletonBoxProps {
  width?: DimensionValue;
  height?: DimensionValue;
  borderRadius?: number;
  style?: StyleProp<ViewStyle>;
}

export function SkeletonBox({
  width = "100%",
  height = 16,
  borderRadius = 8,
  style,
}: SkeletonBoxProps) {
  const opacity = useSharedValue(0.4);

  useEffect(() => {
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.85, { duration: 750, easing: Easing.inOut(Easing.ease) }),
        withTiming(0.4, { duration: 750, easing: Easing.inOut(Easing.ease) })
      ),
      -1,
      true
    );
  }, []);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  return (
    <Animated.View
      style={[
        styles.skeletonBox,
        {
          width,
          height,
          borderRadius,
        },
        animatedStyle,
        style,
      ]}
    />
  );
}

// 1. Team Roster Directory Skeleton
export function TeamRosterSkeleton() {
  return (
    <View style={styles.cardContainer}>
      {[1, 2, 3, 4, 5].map((item, index) => (
        <View
          key={item}
          style={[
            styles.teamRow,
            index > 0 ? styles.rowBorder : null,
          ]}
        >
          {/* Avatar circle */}
          <SkeletonBox width={46} height={46} borderRadius={23} />

          {/* Colleague text details */}
          <View style={styles.flexDetails}>
            <SkeletonBox width="60%" height={14} borderRadius={6} />
            <SkeletonBox width="40%" height={10} borderRadius={5} />
            <SkeletonBox width="30%" height={9} borderRadius={4} />
          </View>

          {/* Status pill */}
          <SkeletonBox width={50} height={12} borderRadius={6} />
        </View>
      ))}
    </View>
  );
}

// 2. Leaves Overview & History Skeleton
export function LeavesOverviewSkeleton() {
  return (
    <View style={styles.gapContainer}>
      {/* Hero Allowance Card Skeleton */}
      <View style={styles.heroCard}>
        <View style={styles.rowBetween}>
          <View style={styles.flexDetails}>
            <SkeletonBox width={140} height={11} borderRadius={4} />
            <SkeletonBox width={64} height={32} borderRadius={8} style={{ marginTop: 6 }} />
          </View>
          <SkeletonBox width={90} height={28} borderRadius={14} />
        </View>
        <View style={[styles.rowBetween, { marginTop: 12 }]}>
          <SkeletonBox width="28%" height={40} borderRadius={12} />
          <SkeletonBox width="28%" height={40} borderRadius={12} />
          <SkeletonBox width="28%" height={40} borderRadius={12} />
        </View>
      </View>

      {/* Leave Request List Skeleton */}
      <View style={styles.cardContainer}>
        {[1, 2, 3].map((item, idx) => (
          <View
            key={item}
            style={[
              styles.leaveRow,
              idx > 0 ? styles.rowBorder : null,
            ]}
          >
            <View style={styles.rowBetween}>
              <SkeletonBox width={120} height={14} borderRadius={6} />
              <SkeletonBox width={60} height={12} borderRadius={6} />
            </View>
            <SkeletonBox width="75%" height={11} borderRadius={4} />
            <View style={styles.rowBetween}>
              <SkeletonBox width={80} height={10} borderRadius={4} />
              <SkeletonBox width={50} height={10} borderRadius={4} />
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

// 3. Attendance Logs Skeleton
export function AttendanceLogsSkeleton() {
  return (
    <View style={styles.gapContainer}>
      {/* Monthly Summary Strip Skeleton */}
      <View style={styles.summaryStrip}>
        <View style={styles.statCol}>
          <SkeletonBox width={70} height={10} borderRadius={4} />
          <SkeletonBox width={45} height={20} borderRadius={6} style={{ marginTop: 6 }} />
        </View>
        <View style={styles.divider} />
        <View style={styles.statCol}>
          <SkeletonBox width={70} height={10} borderRadius={4} />
          <SkeletonBox width={45} height={20} borderRadius={6} style={{ marginTop: 6 }} />
        </View>
        <View style={styles.divider} />
        <View style={styles.statCol}>
          <SkeletonBox width={70} height={10} borderRadius={4} />
          <SkeletonBox width={45} height={20} borderRadius={6} style={{ marginTop: 6 }} />
        </View>
      </View>

      {/* Daily Records Skeleton */}
      <View style={styles.cardContainer}>
        {[1, 2, 3, 4].map((item, idx) => (
          <View
            key={item}
            style={[
              styles.leaveRow,
              idx > 0 ? styles.rowBorder : null,
            ]}
          >
            <View style={styles.rowBetween}>
              <SkeletonBox width={100} height={13} borderRadius={6} />
              <SkeletonBox width={55} height={12} borderRadius={6} />
            </View>
            <View style={[styles.rowBetween, { marginTop: 4 }]}>
              <SkeletonBox width={50} height={12} borderRadius={4} />
              <SkeletonBox width={60} height={10} borderRadius={4} />
              <SkeletonBox width={50} height={12} borderRadius={4} />
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

// 4. Inbox Notifications Skeleton
export function InboxSkeleton() {
  return (
    <View style={styles.gapContainer}>
      {[1, 2, 3].map((item) => (
        <View key={item} style={styles.inboxCard}>
          <View style={styles.rowTop}>
            <SkeletonBox width={38} height={38} borderRadius={16} />
            <View style={[styles.flexDetails, { marginLeft: 12 }]}>
              <SkeletonBox width="70%" height={14} borderRadius={6} />
              <SkeletonBox width="90%" height={11} borderRadius={4} style={{ marginTop: 4 }} />
              <SkeletonBox width="50%" height={10} borderRadius={4} style={{ marginTop: 2 }} />
            </View>
            <SkeletonBox width={30} height={10} borderRadius={4} />
          </View>
        </View>
      ))}
    </View>
  );
}

// 5. Leave Request Detail Sheet Skeleton
export function LeaveDetailSkeleton() {
  return (
    <View style={styles.gapContainer}>
      {/* Hero Request Summary Card Skeleton */}
      <View style={styles.cardContainer}>
        <View style={styles.rowBetween}>
          <View style={styles.flexDetails}>
            <SkeletonBox width={140} height={20} borderRadius={6} />
            <SkeletonBox width={90} height={12} borderRadius={4} style={{ marginTop: 6 }} />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <SkeletonBox width={8} height={8} borderRadius={4} />
            <SkeletonBox width={70} height={12} borderRadius={4} />
          </View>
        </View>

        <View style={[styles.summaryStrip, { marginTop: 14, padding: 12, borderRadius: 12 }]}>
          <SkeletonBox width={150} height={12} borderRadius={4} />
          <SkeletonBox width={65} height={12} borderRadius={4} />
        </View>
      </View>

      {/* Approval Journey Timeline Card Skeleton */}
      <View style={styles.cardContainer}>
        <SkeletonBox width={140} height={11} borderRadius={4} style={{ marginBottom: 12 }} />
        {[1, 2, 3].map((step, idx) => (
          <View key={step} style={[styles.teamRow, { paddingVertical: 8, gap: 12 }]}>
            <SkeletonBox width={16} height={16} borderRadius={8} />
            <View style={styles.flexDetails}>
              <SkeletonBox width={idx === 0 ? "50%" : idx === 1 ? "60%" : "55%"} height={13} borderRadius={5} />
              <SkeletonBox width={idx === 0 ? "70%" : "85%"} height={11} borderRadius={4} style={{ marginTop: 2 }} />
            </View>
          </View>
        ))}
      </View>

      {/* Reason Card Skeleton */}
      <View style={styles.cardContainer}>
        <SkeletonBox width={110} height={11} borderRadius={4} style={{ marginBottom: 8 }} />
        <SkeletonBox width="90%" height={12} borderRadius={4} />
        <SkeletonBox width="60%" height={12} borderRadius={4} style={{ marginTop: 4 }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  skeletonBox: {
    backgroundColor: "#E2E8F0", // Slate 200
  },
  gapContainer: {
    gap: 14,
  },
  cardContainer: {
    backgroundColor: "#FFFFFF",
    borderRadius: 24,
    borderWidth: 1,
    borderColor: "#EEF2F6",
    padding: 16,
    shadowColor: "#0F172A",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 8,
    elevation: 1,
  },
  heroCard: {
    backgroundColor: "#FFFFFF",
    borderRadius: 24,
    borderWidth: 1,
    borderColor: "#E2E5E9",
    padding: 20,
    shadowColor: "#0F172A",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.04,
    shadowRadius: 8,
    elevation: 1,
  },
  summaryStrip: {
    backgroundColor: "#FFFFFF",
    borderRadius: 24,
    borderWidth: 1,
    borderColor: "#E2E8F0",
    padding: 18,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  inboxCard: {
    backgroundColor: "#FFFFFF",
    borderRadius: 20,
    borderWidth: 1,
    borderColor: "#EEF2F6",
    padding: 16,
    shadowColor: "#0F172A",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
    elevation: 1,
  },
  teamRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    gap: 12,
  },
  leaveRow: {
    paddingVertical: 12,
    gap: 6,
  },
  rowBorder: {
    borderTopWidth: 1,
    borderTopColor: "#EEF2F6",
  },
  flexDetails: {
    flex: 1,
    gap: 5,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  statCol: {
    flex: 1,
    alignItems: "center",
  },
  divider: {
    width: 1,
    height: 28,
    backgroundColor: "#E2E8F0",
  },
});
