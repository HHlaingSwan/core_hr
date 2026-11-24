/*
 * From Uiverse.io by Mahmoud-walid - https://uiverse.io/Mahmoud-walid/cuddly-dingo-93
 * MIT License, Copyright (c) Jerry Low - https://codepen.io/jerrylow/pen/JjdrmwY
 */

import React, { useEffect } from "react";
import { View, StyleSheet, StyleProp, ViewStyle } from "react-native";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withRepeat,
  withSequence,
  withTiming,
  Easing,
  runOnJS,
} from "react-native-reanimated";
import Svg, {
  Defs,
  RadialGradient,
  Stop,
  Circle,
  Path,
  G,
} from "react-native-svg";
import * as Haptics from "expo-haptics";

export interface RealBallLoaderProps {
  size?: number;
  enableHaptics?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function RealBallLoader({
  size = 64,
  enableHaptics = true,
  style,
}: RealBallLoaderProps) {
  // --- NATIVE 60-120FPS REANIMATED IMPLEMENTATION ---
  const translateY = useSharedValue(-70);
  const scaleX = useSharedValue(1);
  const scaleY = useSharedValue(1);
  const rotation = useSharedValue(0);

  // Dynamic ground shadow shared values
  const shadowScaleX = useSharedValue(0.5);
  const shadowScaleY = useSharedValue(0.5);
  const shadowOpacity = useSharedValue(0.45);

  const triggerImpactHaptic = () => {
    if (enableHaptics) {
      try {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      } catch {}
    }
  };

  useEffect(() => {
    // 1. Continuous 3D rotation of basketball seams
    rotation.value = withRepeat(
      withTiming(360, {
        duration: 12000,
        easing: Easing.linear,
      }),
      -1,
      false
    );

    // 2. Ball bounce physics with impact squash & stretch
    const customBezier = Easing.bezier(0.42, 0, 0.58, 1);

    translateY.value = withRepeat(
      withSequence(
        // Fall down to ground (0ms -> 540ms)
        withTiming(70, { duration: 540, easing: customBezier }),
        // Impact squish (540ms -> 600ms)
        withTiming(73.5, { duration: 60, easing: Easing.linear }, (finished) => {
          if (finished) {
            runOnJS(triggerImpactHaptic)();
          }
        }),
        // Rebound stretch (600ms -> 660ms)
        withTiming(70, { duration: 60, easing: Easing.linear }),
        // Rise back to apex (660ms -> 1200ms)
        withTiming(-70, { duration: 540, easing: customBezier })
      ),
      -1,
      false
    );

    scaleY.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 540 }),
        withTiming(0.82, { duration: 60, easing: Easing.linear }),
        withTiming(1.16, { duration: 60, easing: Easing.linear }),
        withTiming(1, { duration: 540 })
      ),
      -1,
      false
    );

    scaleX.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 540 }),
        withTiming(1.18, { duration: 60, easing: Easing.linear }),
        withTiming(0.86, { duration: 60, easing: Easing.linear }),
        withTiming(1, { duration: 540 })
      ),
      -1,
      false
    );

    // 3. Dynamic ground shadow matching bounce height & impact spread
    shadowScaleX.value = withRepeat(
      withSequence(
        withTiming(0.9, { duration: 540, easing: customBezier }),
        withTiming(1.3, { duration: 60, easing: Easing.linear }),
        withTiming(0.75, { duration: 60, easing: Easing.linear }),
        withTiming(0.5, { duration: 540, easing: customBezier })
      ),
      -1,
      false
    );

    shadowScaleY.value = withRepeat(
      withSequence(
        withTiming(0.8, { duration: 540, easing: customBezier }),
        withTiming(1.15, { duration: 60, easing: Easing.linear }),
        withTiming(0.7, { duration: 60, easing: Easing.linear }),
        withTiming(0.5, { duration: 540, easing: customBezier })
      ),
      -1,
      false
    );

    shadowOpacity.value = withRepeat(
      withSequence(
        withTiming(0.45, { duration: 540, easing: customBezier }),
        withTiming(0.65, { duration: 60, easing: Easing.linear }),
        withTiming(0.4, { duration: 60, easing: Easing.linear }),
        withTiming(0.18, { duration: 540, easing: customBezier })
      ),
      -1,
      false
    );
  }, []);

  const animatedBallStyle = useAnimatedStyle(() => ({
    transform: [
      { translateY: translateY.value },
      { scaleX: scaleX.value },
      { scaleY: scaleY.value },
    ],
  }));

  const animatedSeamsStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  const animatedShadowStyle = useAnimatedStyle(() => ({
    transform: [
      { translateY: 73 },
      { scaleX: shadowScaleX.value },
      { scaleY: shadowScaleY.value },
    ],
    opacity: shadowOpacity.value,
  }));

  return (
    <View style={[styles.container, style]}>
      {/* 1. Animated Sphere Container (Bounces) */}
      <Animated.View
        style={[
          styles.ballWrapper,
          { width: size, height: size },
          animatedBallStyle,
        ]}
      >
        {/* Basketball Sphere Layer */}
        <View style={StyleSheet.absoluteFill}>
          <Svg width={size} height={size} viewBox="0 0 60 60">
            <Defs>
              <RadialGradient
                id="ballGrad"
                cx="60%"
                cy="33%"
                r="65%"
                fx="60%"
                fy="33%"
              >
                <Stop offset="0%" stopColor="#ff8c16" />
                <Stop offset="80%" stopColor="#c55a00" />
                <Stop offset="100%" stopColor="#8f3d00" />
              </RadialGradient>
            </Defs>
            <Circle
              cx="30"
              cy="30"
              r="28"
              fill="url(#ballGrad)"
              stroke="#262626"
              strokeWidth="2.2"
            />
          </Svg>
        </View>

        {/* 3D Rotating Basketball Seams */}
        <Animated.View style={[StyleSheet.absoluteFill, animatedSeamsStyle]}>
          <Svg width={size} height={size} viewBox="0 0 60 60">
            <G stroke="#262626" strokeWidth="2.2" fill="none">
              <Path d="M30 2 C 30 20, 30 40, 30 58" />
              <Path d="M2 30 C 20 30, 40 30, 58 30" />
              <Path d="M12 8 C 24 20, 24 40, 12 52" />
              <Path d="M48 8 C 36 20, 36 40, 48 52" />
            </G>
          </Svg>
        </Animated.View>
      </Animated.View>

      {/* 2. Dynamic Ground Shadow */}
      <Animated.View
        style={[
          styles.shadow,
          {
            width: size * 0.9,
            height: 7,
            borderRadius: 50,
          },
          animatedShadowStyle,
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    height: 220,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  ballWrapper: {
    position: "relative",
    zIndex: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  shadow: {
    position: "absolute",
    backgroundColor: "#64748B", // Slate-500 soft shadow on light background
    zIndex: 1,
  },
});
