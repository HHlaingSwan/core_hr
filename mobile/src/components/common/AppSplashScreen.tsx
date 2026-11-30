import React, { useEffect, useState, useRef, useCallback } from "react";
import { View, Text, StyleSheet } from "react-native";
import { StatusBar } from "expo-status-bar";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withSpring,
  withRepeat,
  withSequence,
  runOnJS,
  Easing,
} from "react-native-reanimated";
import * as Haptics from "expo-haptics";
import { RealBallLoader } from "./RealBallLoader";

export interface AppSplashScreenProps {
  isReady: boolean;
  onAnimationFinished?: () => void;
}

export function AppSplashScreen({
  isReady,
  onAnimationFinished,
}: AppSplashScreenProps) {
  const [minTimeElapsed, setMinTimeElapsed] = useState(false);
  const hasFinishedRef = useRef(false);

  // 60fps Reanimated shared values
  const containerOpacity = useSharedValue(1);
  const stageScale = useSharedValue(1);
  const ambientGlowScale = useSharedValue(1);
  const ambientGlowOpacity = useSharedValue(0.45);
  const statusPulse = useSharedValue(1);

  // Complete hand-off to the app (guaranteed single invocation)
  const handleFinish = useCallback(() => {
    if (hasFinishedRef.current) return;
    hasFinishedRef.current = true;
    onAnimationFinished?.();
  }, [onAnimationFinished]);

  // Guarantee at least 800ms display so the user experiences the smooth bounce
  useEffect(() => {
    const timer = setTimeout(() => {
      setMinTimeElapsed(true);
    }, 800);
    return () => clearTimeout(timer);
  }, []);

  // Ambient breathing floor glow on light canvas
  useEffect(() => {
    ambientGlowScale.value = withRepeat(
      withSequence(
        withTiming(1.2, { duration: 1200, easing: Easing.inOut(Easing.ease) }),
        withTiming(1.0, { duration: 1200, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      true,
    );

    ambientGlowOpacity.value = withRepeat(
      withSequence(
        withTiming(0.6, { duration: 1200, easing: Easing.inOut(Easing.ease) }),
        withTiming(0.3, { duration: 1200, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      true,
    );

    statusPulse.value = withRepeat(
      withSequence(
        withTiming(0.3, { duration: 800 }),
        withTiming(1.0, { duration: 800 }),
      ),
      -1,
      true,
    );
  }, []);

  // When app is ready and min bounce time elapsed: smooth fade-out exit into workspace
  useEffect(() => {
    if (isReady && minTimeElapsed && !hasFinishedRef.current) {
      try {
        Haptics.notificationAsync(
          Haptics.NotificationFeedbackType.Success,
        ).catch(() => {});
      } catch {}

      // Fade out curtain seamlessly exposing dashboard
      containerOpacity.value = withTiming(
        0,
        {
          duration: 350,
          easing: Easing.out(Easing.ease),
        },
        (finished) => {
          if (finished) {
            runOnJS(handleFinish)();
          }
        },
      );

      stageScale.value = withSpring(1.08, {
        damping: 15,
        stiffness: 180,
        mass: 0.8,
      });

      // Hard safety timer: guarantee dismissal after 600ms no matter what
      const fallbackTimer = setTimeout(() => {
        handleFinish();
      }, 600);

      return () => clearTimeout(fallbackTimer);
    }
  }, [isReady, minTimeElapsed, handleFinish]);

  const animatedContainerStyle = useAnimatedStyle(() => ({
    opacity: containerOpacity.value,
  }));

  const animatedStageStyle = useAnimatedStyle(() => ({
    transform: [{ scale: stageScale.value }],
  }));

  const animatedStatusDotStyle = useAnimatedStyle(() => ({
    opacity: statusPulse.value,
  }));

  return (
    <Animated.View
      pointerEvents={minTimeElapsed && isReady ? "none" : "auto"}
      style={[styles.container, animatedContainerStyle]}
    >
      {/* Dark status bar icons matching the light canvas */}
      <StatusBar style="dark" />

      {/* Atmospheric Ambient Light Pool on Light Canvas */}

      <Animated.View style={[styles.centerStage, animatedStageStyle]}>
        {/* Core Bouncing Ball Animation */}
        <RealBallLoader size={68} enableHaptics={true} />

        {/* Brand Information */}
        <View style={styles.brandContainer}>
          <Text style={styles.brandTitle}>Work Hub</Text>
          <View style={styles.statusRow}>
            <Animated.View
              style={[
                styles.statusDot,
                isReady ? styles.statusDotActive : null,
                animatedStatusDotStyle,
              ]}
            />
            <Text
              style={[
                styles.statusText,
                isReady ? styles.statusTextActive : null,
              ]}
            >
              {isReady ? "Ready" : "Synchronizing workspace..."}
            </Text>
          </View>
        </View>
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "#F8FAFC", // Light surface canvas (exact same as inside screens)
    alignItems: "center",
    justifyContent: "center",
    zIndex: 99999,
  },
  ambientGlow: {
    position: "absolute",
    width: 300,
    height: 300,
    borderRadius: 150,
    backgroundColor: "#DBEAFE", // Soft brand sapphire light pool
    opacity: 0.5,
  },
  centerStage: {
    alignItems: "center",
    justifyContent: "center",
  },
  brandContainer: {
    alignItems: "center",
    marginTop: 18,
    gap: 8,
  },
  brandTitle: {
    fontSize: 22,
    fontWeight: "900",
    color: "#0F172A", // Dark Slate 900
    letterSpacing: 4,
    textTransform: "uppercase",
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: "#60A5FA", // Sky blue pulse during load
  },
  statusDotActive: {
    backgroundColor: "#10B981", // Emerald pulse when ready
  },
  statusText: {
    fontSize: 12,
    fontWeight: "600",
    color: "#64748B", // Slate 500
    letterSpacing: 0.4,
  },
  statusTextActive: {
    color: "#059669", // Emerald 600
    fontWeight: "700",
  },
});
