import React, { useCallback, useEffect } from "react";
import {
  Modal,
  View,
  Text,
  Pressable,
  ScrollView,
  TouchableWithoutFeedback,
  useWindowDimensions,
  Platform,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import * as Haptics from "expo-haptics";
import { ChevronRight, Fingerprint, Trash2 } from "lucide-react-native";
import type { BiometricAccountMeta } from "../../api/tokenStorage";
import { ThemeConfig } from "../../constants/theme";

export interface BiometricAccountSheetProps {
  visible: boolean;
  accounts: BiometricAccountMeta[];
  biometricLabel: string;
  onClose: () => void;
  onSelectAccount: (account: BiometricAccountMeta) => void;
  onRemoveAccount: (account: BiometricAccountMeta) => void;
}

function getRoleTextColor(role: string): string {
  const normalized = role.toLowerCase();
  if (normalized === "admin" || normalized === "superadmin") {
    return "#DC2626";
  }
  if (normalized === "manager") {
    return ThemeConfig.brand.primary;
  }
  if (normalized === "hr" || normalized === "payroll") {
    return "#D97706";
  }
  return "#059669";
}

function getInitials(fullName: string): string {
  return fullName
    .split(" ")
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

export function BiometricAccountSheet({
  visible,
  accounts,
  biometricLabel,
  onClose,
  onSelectAccount,
  onRemoveAccount,
}: BiometricAccountSheetProps) {
  const insets = useSafeAreaInsets();
  const { height: screenHeight } = useWindowDimensions();

  const translateY = useSharedValue(screenHeight);
  const backdropOpacity = useSharedValue(0);
  const isClosing = useSharedValue(false);

  const sheetMaxHeight = Math.min(screenHeight * 0.72, 520);

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.get() * 0.45,
  }));

  const sheetStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.get() }],
  }));

  useEffect(() => {
    if (visible) {
      isClosing.set(false);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

      translateY.set(screenHeight);
      backdropOpacity.set(0);

      translateY.set(withSpring(0, { damping: 24, stiffness: 240, mass: 0.8 }));
      backdropOpacity.set(withTiming(1, { duration: 200 }));
    }
  }, [visible, screenHeight, translateY, backdropOpacity, isClosing]);

  const handleDismiss = useCallback(() => {
    if (isClosing.get()) return;
    isClosing.set(true);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

    backdropOpacity.set(withTiming(0, { duration: 160 }));
    translateY.set(
      withTiming(screenHeight, { duration: 180 }, (finished) => {
        if (finished) {
          runOnJS(onClose)();
        }
      }),
    );
  }, [backdropOpacity, isClosing, onClose, screenHeight, translateY]);

  const panGesture = Gesture.Pan()
    .onUpdate((event) => {
      if (event.translationY > 0) {
        translateY.set(event.translationY);
      }
    })
    .onEnd((event) => {
      if (event.translationY > 80 || event.velocityY > 500) {
        runOnJS(handleDismiss)();
      } else {
        translateY.set(withSpring(0, { damping: 20, stiffness: 220 }));
      }
    });

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={handleDismiss}
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View className="flex-1 justify-end">
          <TouchableWithoutFeedback onPress={handleDismiss}>
            <Animated.View
              style={backdropStyle}
              className="absolute inset-0 bg-black"
            />
          </TouchableWithoutFeedback>

          <Animated.View
            style={[
              {
                maxHeight: sheetMaxHeight,
                borderTopLeftRadius: 32,
                borderTopRightRadius: 32,
                paddingBottom: Math.max(insets.bottom, 16) + 8,
                ...Platform.select({
                  ios: { borderCurve: "continuous" },
                  default: {},
                }),
              },
              sheetStyle,
            ]}
            className="bg-surface-card border-t border-surface-border shadow-2xl shadow-black/25 overflow-hidden flex-col"
          >
            {/* Native Swipe-Down Drag Handle & Header (No Close Button per Sheet Standard) */}
            <GestureDetector gesture={panGesture}>
              <View>
                <View className="w-full items-center pt-3 pb-2">
                  <View className="w-12 h-1.5 rounded-full bg-surface-border" />
                </View>

                <View className="px-6 pt-1 pb-3.5 border-b border-surface-border flex-row items-center gap-3">
                  <View className="w-10 h-10 rounded-full bg-brand-primary/10 items-center justify-center">
                    <Fingerprint size={20} color={ThemeConfig.brand.primary} />
                  </View>
                  <View className="flex-1 min-w-0">
                    <Text className="text-lg font-extrabold text-content-primary tracking-tight">
                      Choose Account
                    </Text>
                    <Text className="text-xs font-medium text-content-secondary mt-0.5">
                      Select an enrolled profile to unlock with {biometricLabel}
                    </Text>
                  </View>
                </View>
              </View>
            </GestureDetector>

            <ScrollView
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{
                paddingHorizontal: 20,
                paddingTop: 14,
                paddingBottom: 10,
                gap: 10,
              }}
            >
              {accounts.map((account) => {
                const roleColor = getRoleTextColor(account.role);
                return (
                  <View
                    key={account.userId}
                    className="flex-row items-center rounded-2xl bg-slate-50 border border-slate-200/80 overflow-hidden"
                  >
                    <Pressable
                      onPress={() => onSelectAccount(account)}
                      style={({ pressed }) => ({
                        opacity: pressed ? 0.72 : 1,
                      })}
                      className="flex-1 flex-row items-center gap-3 p-3.5 min-w-0"
                      accessibilityRole="button"
                      accessibilityLabel={`Sign in as ${account.fullName}, ${account.role}`}
                    >
                      <View className="w-10 h-10 rounded-full bg-brand-primary items-center justify-center shrink-0">
                        <Text className="text-xs font-extrabold text-white">
                          {getInitials(account.fullName)}
                        </Text>
                      </View>

                      <View className="flex-1 min-w-0">
                        <Text
                          numberOfLines={1}
                          className="text-sm font-bold text-content-primary"
                        >
                          {account.fullName}
                        </Text>
                        <Text
                          numberOfLines={1}
                          className="text-xs text-content-secondary mt-0.5"
                        >
                          {account.email}
                        </Text>
                        <View className="flex-row items-center gap-1.5 mt-1">
                          <View
                            style={{ backgroundColor: roleColor }}
                            className="w-1.5 h-1.5 rounded-full"
                          />
                          <Text
                            style={{ color: roleColor }}
                            className="text-[11px] font-bold uppercase tracking-wider"
                          >
                            {account.role}
                          </Text>
                        </View>
                      </View>

                      <ChevronRight size={16} color={ThemeConfig.content.muted} />
                    </Pressable>

                    <Pressable
                      onPress={() => onRemoveAccount(account)}
                      hitSlop={8}
                      style={({ pressed }) => ({
                        opacity: pressed ? 0.55 : 1,
                      })}
                      className="px-3.5 py-4 border-l border-slate-200/70 items-center justify-center"
                      accessibilityRole="button"
                      accessibilityLabel={`Remove ${account.email} from biometric sign-in`}
                    >
                      <Trash2 size={15} color="#94A3B8" />
                    </Pressable>
                  </View>
                );
              })}
            </ScrollView>
          </Animated.View>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}
