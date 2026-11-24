import React from "react";
import { View, Text, TouchableOpacity } from "react-native";
import LottieView from "lottie-react-native";
import * as Haptics from "expo-haptics";
import { RefreshCw, AlertTriangle } from "lucide-react-native";
import { ThemeConfig } from "../../constants/theme";

const ERROR_404_SOURCE = require("../../../assets/animations/error-404.lottie");

export interface ApiErrorViewProps {
  title?: string;
  message?: string;
  onRetry: () => void | Promise<any>;
  isRetrying?: boolean;
}

export function ApiErrorView({
  title = "Connection Unavailable",
  message = "Unable to connect to the Omni HR server. Please check your network connection or ensure the backend server is running.",
  onRetry,
  isRetrying = false,
}: ApiErrorViewProps) {
  const handleRetry = () => {
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    } catch {}
    onRetry();
  };

  return (
    <View className="flex-1 items-center justify-center px-6 py-8">
      {/* 1. MOTION STAGE CONTAINER (Error 404 Lottie Animation) */}
      <View className="w-full items-center justify-center mb-4">
        <View className="w-56 h-48 items-center justify-center">
          <LottieView
            source={ERROR_404_SOURCE}
            autoPlay
            loop
            resizeMode="contain"
            style={{ width: "100%", height: "100%" }}
          />
        </View>
      </View>

      {/* 2. ERROR CARD CONTENT */}
      <View className="w-full max-w-sm bg-white border border-slate-200/80 rounded-3xl p-6 shadow-sm shadow-slate-900/5 items-center gap-3">
        {/* Error Indicator Pill */}
        <View className="flex-row items-center gap-1.5 py-1 px-3 rounded-full bg-rose-50 border border-rose-200/60">
          <AlertTriangle size={12} color="#E11D48" />
          <Text className="text-[11px] font-bold text-rose-700 uppercase tracking-wider">
            Connection Interrupted
          </Text>
        </View>

        {/* Heading */}
        <Text className="text-lg font-black text-slate-900 text-center tracking-tight mt-1">
          {title}
        </Text>

        {/* Informative Error Message */}
        <Text className="text-xs text-slate-500 text-center leading-relaxed">
          {message}
        </Text>

        {/* Prominent Action Button: Retry Connection */}
        <TouchableOpacity
          onPress={handleRetry}
          disabled={isRetrying}
          activeOpacity={0.8}
          className="w-full mt-3 py-3.5 rounded-2xl bg-brand-primary active:bg-brand-primary-dark items-center justify-center flex-row gap-2 shadow-sm shadow-brand-primary/25"
          accessibilityRole="button"
          accessibilityLabel="Retry connection"
        >
          <RefreshCw
            size={16}
            color="#FFFFFF"
            className={isRetrying ? "animate-spin" : ""}
          />
          <Text className="text-sm font-bold text-white">
            {isRetrying ? "Reconnecting..." : "Retry Connection"}
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}
