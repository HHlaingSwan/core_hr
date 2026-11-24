import React, { useEffect, useRef } from "react";
import {
  Modal,
  View,
  Text,
  TouchableOpacity,
  TouchableWithoutFeedback,
  StyleSheet,
} from "react-native";
import LottieView from "lottie-react-native";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import * as Haptics from "expo-haptics";
import { CheckCircle2, Clock, MapPin } from "lucide-react-native";
import { useAttendanceStore } from "../../stores";

const PUNCH_SUCCESS_SOURCE = require("../../../assets/animations/punch-in-out-success.lottie");

export function PunchSuccessModal() {
  const { punchSuccess, dismissPunchSuccess } = useAttendanceStore();
  const animationRef = useRef<LottieView>(null);

  const scale = useSharedValue(0.85);
  const opacity = useSharedValue(0);

  // Unconditionally declared at the top level to strictly follow React Rules of Hooks
  const animatedModalStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ scale: scale.value }],
  }));

  useEffect(() => {
    if (punchSuccess) {
      // Success haptic notification
      try {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
          () => {}
        );
      } catch {}

      // Spring entrance
      scale.value = withSpring(1, { damping: 14, stiffness: 200 });
      opacity.value = withTiming(1, { duration: 180 });

      // Auto dismiss after 2.4s
      const timer = setTimeout(() => {
        dismissPunchSuccess();
      }, 2400);

      return () => clearTimeout(timer);
    } else {
      scale.value = 0.85;
      opacity.value = 0;
    }
  }, [punchSuccess, dismissPunchSuccess, scale, opacity]);

  if (!punchSuccess) return null;

  const isCheckIn = punchSuccess.type === "check_in";
  const title = isCheckIn ? "Checked In!" : "Checked Out!";
  const subtitle = isCheckIn
    ? "Your attendance is verified and logged."
    : "Shift completed. Have a restful evening!";

  return (
    <Modal
      visible={!!punchSuccess}
      transparent
      animationType="none"
      onRequestClose={dismissPunchSuccess}
    >
      <TouchableWithoutFeedback onPress={dismissPunchSuccess}>
        <View style={styles.backdrop}>
          <TouchableWithoutFeedback>
            <Animated.View style={[styles.modalCard, animatedModalStyle]}>
              {/* 1. LOTTIE CELEBRATION ANIMATION */}
              <View style={styles.animationContainer}>
                <LottieView
                  ref={animationRef}
                  source={PUNCH_SUCCESS_SOURCE}
                  autoPlay
                  loop={false}
                  resizeMode="contain"
                  style={styles.lottie}
                />
              </View>

              {/* 2. SUCCESS HEADINGS */}
              <View style={styles.textContainer}>
                <Text style={styles.titleText}>{title}</Text>
                <Text style={styles.subtitleText}>{subtitle}</Text>
              </View>

              {/* 3. METRIC TAG STRIP */}
              <View style={styles.metaStrip}>
                <View style={styles.metaItem}>
                  <Clock size={13} color="#475569" />
                  <Text style={styles.metaLabel}>Time:</Text>
                  <Text style={styles.metaValue}>{punchSuccess.time}</Text>
                </View>

                {punchSuccess.locationLabel && (
                  <View style={styles.metaItem}>
                    <MapPin size={13} color="#059669" />
                    <Text style={styles.metaValueVerified} numberOfLines={1}>
                      {punchSuccess.locationLabel}
                    </Text>
                  </View>
                )}
              </View>

              {/* 4. DISMISS BUTTON */}
              <TouchableOpacity
                onPress={dismissPunchSuccess}
                activeOpacity={0.8}
                style={styles.doneButton}
                accessibilityRole="button"
                accessibilityLabel="Close confirmation"
              >
                <Text style={styles.doneButtonText}>Done</Text>
              </TouchableOpacity>
            </Animated.View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(15, 23, 42, 0.65)", // Slate 900 blur backdrop
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  modalCard: {
    width: "100%",
    maxWidth: 340,
    backgroundColor: "#FFFFFF",
    borderRadius: 28,
    paddingHorizontal: 24,
    paddingTop: 28,
    paddingBottom: 22,
    alignItems: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.15,
    shadowRadius: 20,
    elevation: 10,
    gap: 16,
  },
  animationContainer: {
    width: 140,
    height: 140,
    alignItems: "center",
    justifyContent: "center",
  },
  lottie: {
    width: "100%",
    height: "100%",
  },
  textContainer: {
    alignItems: "center",
    gap: 4,
  },
  titleText: {
    fontSize: 20,
    fontWeight: "900",
    color: "#0F172A",
    textAlign: "center",
    letterSpacing: -0.3,
  },
  subtitleText: {
    fontSize: 13,
    color: "#64748B",
    textAlign: "center",
    lineHeight: 18,
    paddingHorizontal: 8,
  },
  metaStrip: {
    width: "100%",
    backgroundColor: "#F8FAFC",
    borderWidth: 1,
    borderColor: "#EEF2F6",
    borderRadius: 16,
    paddingVertical: 10,
    paddingHorizontal: 14,
    gap: 6,
  },
  metaItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  metaLabel: {
    fontSize: 12,
    color: "#64748B",
    fontWeight: "500",
  },
  metaValue: {
    fontSize: 12,
    color: "#0F172A",
    fontWeight: "700",
  },
  metaValueVerified: {
    fontSize: 12,
    color: "#059669",
    fontWeight: "700",
    flex: 1,
  },
  doneButton: {
    width: "100%",
    backgroundColor: "#1F3FBF",
    borderRadius: 18,
    paddingVertical: 13,
    alignItems: "center",
    justifyContent: "center",
  },
  doneButtonText: {
    color: "#FFFFFF",
    fontSize: 14,
    fontWeight: "700",
  },
});
