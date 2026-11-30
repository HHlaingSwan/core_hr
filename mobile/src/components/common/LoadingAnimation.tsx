import React, { useRef, useEffect, useCallback, useState } from "react";
import {
  View,
  StyleSheet,
  StyleProp,
  ViewStyle,
  DimensionValue,
  LayoutChangeEvent,
  Platform,
} from "react-native";
import LottieView from "lottie-react-native";

export interface LoadingAnimationProps {
  width?: DimensionValue;
  height?: DimensionValue;
  size?: number;
  aspectRatio?: number;
  loop?: boolean;
  autoPlay?: boolean;
  replayKey?: number;
  style?: StyleProp<ViewStyle>;
  source?: any;
}

const DEFAULT_LOTTIE_SOURCE = require("../../../assets/animations/loading-animation.lottie");

// Native panoramic aspect ratio of the 556x240 animation
const NATIVE_ASPECT_RATIO = 556 / 240;

export function LoadingAnimation({
  width = "100%",
  size,
  aspectRatio = NATIVE_ASPECT_RATIO,
  loop = true,
  autoPlay = true,
  replayKey = 0,
  style,
  source = DEFAULT_LOTTIE_SOURCE,
}: LoadingAnimationProps) {
  const animationRef = useRef<LottieView>(null);
  const [measuredSize, setMeasuredSize] = useState<{
    width: number;
    height: number;
  } | null>(null);

  const playAnimation = useCallback(() => {
    if (!autoPlay) return;
    animationRef.current?.play();
  }, [autoPlay]);

  const handleAnimationLoaded = useCallback(() => {
    if (!autoPlay) return;
    animationRef.current?.reset();
    animationRef.current?.play();
  }, [autoPlay]);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width: w, height: h } = event.nativeEvent.layout;
      if (w > 0 && h > 0) {
        setMeasuredSize((prev) =>
          prev && prev.width === w && prev.height === h
            ? prev
            : { width: w, height: h },
        );
        playAnimation();
      }
    },
    [playAnimation],
  );

  // Replay safely after screen fade transition settles without remounting native view
  useEffect(() => {
    if (!autoPlay) return;
    if (replayKey > 0) {
      animationRef.current?.reset();
    }
    const rafId = requestAnimationFrame(() => {
      playAnimation();
    });
    const earlyTimer = setTimeout(() => {
      playAnimation();
    }, 150);
    const settledTimer = setTimeout(() => {
      playAnimation();
    }, 350);

    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(earlyTimer);
      clearTimeout(settledTimer);
    };
  }, [autoPlay, replayKey, playAnimation]);

  // If size is provided, use size as width while preserving natural panoramic aspect ratio
  const containerWidth: DimensionValue = size ? size : width;

  return (
    <View
      onLayout={handleLayout}
      collapsable={false}
      style={[
        styles.container,
        {
          width: containerWidth,
          aspectRatio,
          maxHeight: "100%",
          maxWidth: "100%",
          minHeight: 120,
          backgroundColor: "transparent",
        },
        style,
      ]}
    >
      <LottieView
        ref={animationRef}
        source={source}
        autoPlay={autoPlay}
        loop={loop}
        resizeMode="contain"
        renderMode={Platform.OS === "android" ? "SOFTWARE" : "AUTOMATIC"}
        onAnimationLoaded={handleAnimationLoaded}
        style={
          measuredSize
            ? {
                width: measuredSize.width,
                height: measuredSize.height,
                backgroundColor: "transparent",
              }
            : {
                width: "100%",
                height: "100%",
                backgroundColor: "transparent",
              }
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "transparent",
  },
});
