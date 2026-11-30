import React, { useState, useEffect } from "react";
import {
  View,
  Text,
  Pressable,
  Switch,
  Modal,
  TextInput,
  TouchableWithoutFeedback,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import Constants from "expo-constants";
import { Image } from "expo-image";
import * as Haptics from "expo-haptics";
import * as LocalAuthentication from "expo-local-authentication";
import * as ImagePicker from "expo-image-picker";
import Animated, {
  useSharedValue,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  interpolate,
  Extrapolation,
} from "react-native-reanimated";
import {
  Mail,
  Building,
  Shield,
  MapPin,
  Clock,
  CalendarDays,
  CreditCard,
  Bell,
  ChevronRight,
  LogOut,
  Fingerprint,
  Pencil,
  Camera,
  Phone,
  User,
  Landmark,
} from "lucide-react-native";

import { useAuthStore, useLeaveStore, useToastStore } from "../../stores";
import { ThemeConfig } from "../../constants/theme";
import {
  enrollBiometricAccount,
  getRefreshToken,
  isBiometricEnrolledForUser,
  removeBiometricAccount,
} from "../../api/tokenStorage";

export default function ProfileScreen() {
  const router = useRouter();
  const { user, role, logout, updateProfile } = useAuthStore();
  const { myRequests } = useLeaveStore();
  const { showToast } = useToastStore();

  const [editSheetOpen, setEditSheetOpen] = useState(false);
  const [editPhone, setEditPhone] = useState(user?.phone || "");
  const [editAddress, setEditAddress] = useState(user?.currentAddress || "");
  const [editAvatar, setEditAvatar] = useState(user?.avatarUrl || "");
  const [isSavingProfile, setIsSavingProfile] = useState(false);

  const openEditSheet = () => {
    setEditPhone(user?.phone || "");
    setEditAddress(user?.currentAddress || "");
    setEditAvatar(user?.avatarUrl || "");
    setEditSheetOpen(true);
  };

  const handlePickPhoto = async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        showToast("Media library permission is required to pick a photo", "warning");
        return;
      }
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.5,
        base64: true,
      });
      if (!res.canceled && res.assets[0]?.base64) {
        setEditAvatar(`data:image/jpeg;base64,${res.assets[0].base64}`);
      }
    } catch {
      showToast("Could not select image", "warning");
    }
  };

  const handleSaveProfile = async () => {
    if (isSavingProfile) return;
    setIsSavingProfile(true);
    const ok = await updateProfile({
      phone: editPhone.trim(),
      currentAddress: editAddress.trim(),
      avatarUrl: editAvatar || undefined,
    });
    setIsSavingProfile(false);
    if (ok) {
      showToast("Profile updated", "success");
      setEditSheetOpen(false);
    } else {
      showToast(useAuthStore.getState().error || "Failed to update profile", "warning");
    }
  };

  const [isBiometricEnabled, setIsBiometricEnabled] = useState(false);
  const [isTogglingBiometric, setIsTogglingBiometric] = useState(false);
  const [biometricTypeLabel, setBiometricTypeLabel] =
    useState("Biometric Login");
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null);
  const isImageValid = !!user?.avatarUrl && failedAvatarUrl !== user.avatarUrl;

  useEffect(() => {
    let isMounted = true;
    (async () => {
      try {
        const types =
          await LocalAuthentication.supportedAuthenticationTypesAsync();
        if (isMounted) {
          if (
            types.includes(
              LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION,
            )
          ) {
            setBiometricTypeLabel("Face ID");
          } else if (
            types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT)
          ) {
            setBiometricTypeLabel("Fingerprint / Touch ID");
          } else {
            setBiometricTypeLabel("Biometric Security");
          }
        }

        if (user?.id) {
          const enrolled = await isBiometricEnrolledForUser(user.id);
          if (isMounted) setIsBiometricEnabled(enrolled);
        } else if (isMounted) {
          setIsBiometricEnabled(false);
        }
      } catch {}
    })();
    return () => {
      isMounted = false;
    };
  }, [user?.id]);

  const handleToggleBiometric = async () => {
    if (isTogglingBiometric || !user) return;
    setIsTogglingBiometric(true);

    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      const hasHardware = await LocalAuthentication.hasHardwareAsync();
      if (!hasHardware) {
        showToast("Biometric hardware not available on this device", "warning");
        return;
      }

      const isEnrolled = await LocalAuthentication.isEnrolledAsync();
      if (!isEnrolled) {
        showToast(
          `Please enroll ${biometricTypeLabel} in device Settings first`,
          "warning",
        );
        return;
      }

      const nextEnabled = !isBiometricEnabled;
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: nextEnabled
          ? `Authenticate to enable ${biometricTypeLabel} login`
          : `Authenticate to disable ${biometricTypeLabel} login`,
        fallbackLabel: "Use device passcode",
      });

      if (!result.success) return;

      if (nextEnabled) {
        const refreshToken = await getRefreshToken();
        if (!refreshToken) {
          showToast(
            "Session token missing. Please sign in with password once.",
            "warning",
          );
          return;
        }
        await enrollBiometricAccount(user, refreshToken);
        setIsBiometricEnabled(true);
        showToast(
          `${biometricTypeLabel} sign-in enabled for ${user.email}`,
          "success",
        );
      } else {
        await removeBiometricAccount(user.id);
        setIsBiometricEnabled(false);
        showToast(`${biometricTypeLabel} sign-in disabled`, "info");
      }
    } catch {
      showToast("Biometric verification could not be completed", "warning");
    } finally {
      setIsTogglingBiometric(false);
    }
  };

  const scrollY = useSharedValue(0);

  const scrollHandler = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.value = event.contentOffset.y;
    },
  });

  const initials = (user?.fullName || "Employee")
    .split(" ")
    .map((n) => n[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  // Telegram-style avatar shrink animation: 1.0 (104px) -> 0.54 (56px)
  const avatarAnimStyle = useAnimatedStyle(() => {
    const scale = interpolate(
      scrollY.value,
      [0, 110],
      [1.0, 0.54],
      Extrapolation.CLAMP,
    );
    const translateY = interpolate(
      scrollY.value,
      [0, 110],
      [0, 14],
      Extrapolation.CLAMP,
    );

    return {
      transform: [{ translateY }, { scale }],
    };
  });

  // Hero extra details collapse and fade on scroll
  const heroDetailsAnimStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      scrollY.value,
      [0, 60],
      [1, 0],
      Extrapolation.CLAMP,
    );
    const height = interpolate(
      scrollY.value,
      [0, 60],
      [64, 0],
      Extrapolation.CLAMP,
    );

    return {
      opacity,
      height,
      overflow: "hidden" as const,
    };
  });

  // Sticky top bar header border fades in on scroll
  const headerBorderAnimStyle = useAnimatedStyle(() => {
    const borderOpacity = interpolate(
      scrollY.value,
      [15, 60],
      [0, 1],
      Extrapolation.CLAMP,
    );
    return {
      borderBottomColor: `rgba(226, 232, 240, ${borderOpacity})`,
      borderBottomWidth: 1,
    };
  });

  // Sticky top bar title appears centered when hero scrolls up
  const topBarTitleAnimStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      scrollY.value,
      [50, 95],
      [0, 1],
      Extrapolation.CLAMP,
    );
    const translateY = interpolate(
      scrollY.value,
      [50, 95],
      [8, 0],
      Extrapolation.CLAMP,
    );

    return {
      opacity,
      transform: [{ translateY }],
    };
  });

  const pendingLeavesCount = myRequests.filter(
    (r) => r.status === "Pending",
  ).length;

  return (
    <SafeAreaView edges={["top"]} className="flex-1 bg-surface-background">
      {/* 1. STICKY CENTERED TOP BAR (No static title; Name & Role center on scroll) */}
      <Animated.View
        style={[headerBorderAnimStyle]}
        className="h-12 px-4 items-center justify-center bg-surface-background z-20"
      >
        <Animated.View
          style={[topBarTitleAnimStyle]}
          className="items-center justify-center"
        >
          <Text
            numberOfLines={1}
            className="text-sm font-bold text-content-primary text-center"
          >
            {user?.fullName || "Employee"}
          </Text>
          <Text
            numberOfLines={1}
            className="text-[10px] font-medium text-brand-primary text-center"
          >
            {user?.designation ||
              (role === "Manager" ? "Manager" : "Staff")}
          </Text>
        </Animated.View>
      </Animated.View>

      {/* 2. SCROLLABLE BODY */}
      <Animated.ScrollView
        onScroll={scrollHandler}
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: 130,
          gap: 16,
        }}
      >
        {/* TELEGRAM-STYLE CENTERED HERO */}
        <View className="items-center justify-center pt-2 pb-1">
          {/* Animated Centered Large Avatar */}
          <Animated.View
            style={[avatarAnimStyle]}
            className="w-[104px] h-[104px] rounded-full bg-slate-100 items-center justify-center p-1 border-2 border-white shadow-md shadow-slate-900/10"
          >
            <View className="w-full h-full rounded-full overflow-hidden bg-slate-200">
              {isImageValid ? (
                <Image
                  key={user?.avatarUrl}
                  source={{ uri: user?.avatarUrl }}
                  style={{ width: "100%", height: "100%" }}
                  contentFit="cover"
                  transition={200}
                  onError={() => setFailedAvatarUrl(user?.avatarUrl || null)}
                />
              ) : (
                <View className="w-full h-full bg-brand-primary items-center justify-center">
                  <Text className="text-2xl font-bold text-brand-on-primary tracking-wider">
                    {initials}
                  </Text>
                </View>
              )}
            </View>
          </Animated.View>

          {/* Centered Name & Role Pill */}
          <View className="items-center mt-3 gap-1">
            {/* Animated Subtitle, Designation & Code (Collapses smoothly on scroll) */}
            <Animated.View
              style={[heroDetailsAnimStyle]}
              className="items-center justify-center w-full"
            >
              <Text className="text-xl font-bold text-content-primary tracking-tight text-center">
                {user?.fullName || "Employee"}
              </Text>
              <Text
                numberOfLines={1}
                className="text-xs text-content-secondary font-medium text-center"
              >
                {user?.designation ||
                  (role === "Manager" ? "Manager" : "Staff")}
              </Text>
            </Animated.View>
          </View>
        </View>

        {/* CARD 1: ESSENTIAL WORK & JOB INFO */}
        <View className="bg-surface-card border border-surface-border rounded-3xl p-5 shadow-sm shadow-content-primary/5 gap-3.5">
          <View className="flex-row items-center justify-between mb-0.5">
            <Text className="text-sm font-bold text-content-primary">
              Job & Work Details
            </Text>
            <Pressable
              onPress={openEditSheet}
              hitSlop={8}
              className="flex-row items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-100 active:opacity-75"
            >
              <Pencil size={12} color="#0F172A" />
              <Text className="text-[11px] font-bold text-content-primary">
                Edit Contact
              </Text>
            </Pressable>
          </View>

          {[
            {
              icon: Shield,
              label: "Employee ID",
              value: user?.employeeCode || "—",
            },
            {
              icon: Mail,
              label: "Work Email",
              value: user?.email || "—",
            },
            {
              icon: Building,
              label: "Department",
              value: user?.department || "General",
            },
            {
              icon: Shield,
              label: "Reporting Lead",
              value: user?.reportingManagerName || "—",
            },
            {
              icon: MapPin,
              label: "Location",
              value: user?.workLocation || "Assigned Branch",
            },
            {
              icon: Clock,
              label: "Employment Type",
              value: user?.employmentType || "Full-time",
            },
            {
              icon: CalendarDays,
              label: "Join Date",
              value: user?.joinDate || "—",
            },
            ...(user?.probationEndDate
              ? [
                  {
                    icon: CalendarDays,
                    label: "Probation End",
                    value: user.probationEndDate,
                  },
                ]
              : []),
          ].map((item, index) => {
            const IconComp = item.icon;
            return (
              <View
                key={item.label}
                className={`flex-row items-center justify-between ${
                  index > 0 ? "pt-3.5 border-t border-surface-border/70" : ""
                }`}
              >
                <View className="flex-row items-center gap-3">
                  <View className="w-7 h-7 rounded-full bg-slate-100 items-center justify-center">
                    <IconComp size={14} color="#475569" />
                  </View>
                  <Text className="text-xs font-semibold text-content-secondary">
                    {item.label}
                  </Text>
                </View>
                <Text
                  numberOfLines={1}
                  className="text-xs font-bold text-content-primary max-w-[55%] text-right"
                >
                  {item.value}
                </Text>
              </View>
            );
          })}
        </View>

        {/* CARD 1B: PERSONAL & EMERGENCY DETAILS (Read-Only Sensitive Fields) */}
        <View className="bg-surface-card border border-surface-border rounded-3xl p-5 shadow-sm shadow-content-primary/5 gap-3.5">
          <Text className="text-sm font-bold text-content-primary mb-0.5">
            Personal Details
          </Text>

          {[
            { icon: User, label: "NRC / Passport", value: user?.nrcNumber || "—" },
            { icon: CalendarDays, label: "Date of Birth", value: user?.dateOfBirth || "—" },
            { icon: User, label: "Gender / Marital", value: [user?.gender, user?.maritalStatus].filter(Boolean).join(" · ") || "—" },
            { icon: Phone, label: "Phone Number", value: user?.phone || "—" },
            { icon: Mail, label: "Personal Email", value: user?.personalEmail || "—" },
            { icon: MapPin, label: "Current Address", value: user?.currentAddress || "—" },
            {
              icon: Phone,
              label: "Emergency Contact",
              value: user?.emergencyContactName
                ? `${user.emergencyContactName}${user.emergencyContactRelationship ? ` (${user.emergencyContactRelationship})` : ""} · ${user.emergencyContactPhone || ""}`
                : "—",
            },
          ].map((item, index) => {
            const IconComp = item.icon;
            return (
              <View
                key={item.label}
                className={`flex-row items-center justify-between ${
                  index > 0 ? "pt-3.5 border-t border-surface-border/70" : ""
                }`}
              >
                <View className="flex-row items-center gap-3">
                  <View className="w-7 h-7 rounded-full bg-slate-100 items-center justify-center">
                    <IconComp size={14} color="#475569" />
                  </View>
                  <Text className="text-xs font-semibold text-content-secondary">
                    {item.label}
                  </Text>
                </View>
                <Text
                  numberOfLines={2}
                  className="text-xs font-bold text-content-primary max-w-[55%] text-right"
                >
                  {item.value}
                </Text>
              </View>
            );
          })}
        </View>

        {/* CARD 1C: BANK INFO (Read-Only) */}
        <View className="bg-surface-card border border-surface-border rounded-3xl p-5 shadow-sm shadow-content-primary/5 gap-3.5">
          <Text className="text-sm font-bold text-content-primary mb-0.5">
            Bank Details (Payroll)
          </Text>

          {[
            { icon: Landmark, label: "Bank Name", value: user?.bankName || "—" },
            { icon: User, label: "Account Holder", value: user?.bankAccountHolderName || "—" },
            { icon: CreditCard, label: "Account Number", value: user?.bankAccountNumber || "—" },
          ].map((item, index) => {
            const IconComp = item.icon;
            return (
              <View
                key={item.label}
                className={`flex-row items-center justify-between ${
                  index > 0 ? "pt-3.5 border-t border-surface-border/70" : ""
                }`}
              >
                <View className="flex-row items-center gap-3">
                  <View className="w-7 h-7 rounded-full bg-slate-100 items-center justify-center">
                    <IconComp size={14} color="#475569" />
                  </View>
                  <Text className="text-xs font-semibold text-content-secondary">
                    {item.label}
                  </Text>
                </View>
                <Text
                  numberOfLines={1}
                  className="text-xs font-bold text-content-primary max-w-[55%] text-right"
                >
                  {item.value}
                </Text>
              </View>
            );
          })}
        </View>

        {/* CARD 2: QUICK RECORDS & HUBS (1-Tap Navigations) */}
        <View className="bg-surface-card border border-surface-border rounded-3xl p-5 shadow-sm shadow-content-primary/5 gap-3.5">
          <Text className="text-sm font-bold text-content-primary mb-0.5">
            My Records & Hubs
          </Text>

          {/* Attendance Hub */}
          <Pressable
            onPress={() => router.push("/attendance")}
            hitSlop={6}
            className="flex-row items-center justify-between active:opacity-75"
            accessibilityRole="button"
            accessibilityLabel="Open attendance screen"
          >
            <View className="flex-row items-center gap-3">
              <View className="w-8 h-8 rounded-full bg-brand-primary-light items-center justify-center">
                <Clock size={15} color={ThemeConfig.brand.primary} />
              </View>
              <View>
                <Text className="text-xs font-bold text-content-primary">
                  Attendance Records
                </Text>
                <Text className="text-[11px] text-content-muted mt-0.5">
                  168.5h worked · 98% on-time
                </Text>
              </View>
            </View>
            <ChevronRight size={14} color={ThemeConfig.content.muted} />
          </Pressable>

          {/* Time Off & Leaves */}
          <Pressable
            onPress={() => router.push("/leaves")}
            hitSlop={6}
            className="flex-row items-center justify-between pt-3.5 border-t border-surface-border/70 active:opacity-75"
            accessibilityRole="button"
            accessibilityLabel="Open time off and leaves hub"
          >
            <View className="flex-row items-center gap-3">
              <View className="w-8 h-8 rounded-full bg-brand-primary-light items-center justify-center">
                <CalendarDays size={15} color={ThemeConfig.brand.primary} />
              </View>
              <View>
                <Text className="text-xs font-bold text-content-primary">
                  Time Off & Leaves
                </Text>
                <Text className="text-[11px] text-content-muted mt-0.5">
                  18 days left ·{" "}
                  {pendingLeavesCount > 0
                    ? `${pendingLeavesCount} pending`
                    : "all approved"}
                </Text>
              </View>
            </View>
            <ChevronRight size={14} color={ThemeConfig.content.muted} />
          </Pressable>

          {/* Payroll & Payslips */}
          <Pressable
            onPress={() => router.push("/(tabs)/payroll" as any)}
            hitSlop={6}
            className="flex-row items-center justify-between pt-3.5 border-t border-surface-border/70 active:opacity-75"
            accessibilityRole="button"
            accessibilityLabel="Open payroll and payslips"
          >
            <View className="flex-row items-center gap-3">
              <View className="w-8 h-8 rounded-full bg-brand-primary-light items-center justify-center">
                <CreditCard size={15} color={ThemeConfig.brand.primary} />
              </View>
              <View>
                <Text className="text-xs font-bold text-content-primary">
                  Payroll & Payslips
                </Text>
                <Text className="text-[11px] text-content-muted mt-0.5">
                  Direct deposit · Semi-monthly
                </Text>
              </View>
            </View>
            <ChevronRight size={14} color={ThemeConfig.content.muted} />
          </Pressable>
        </View>

        {/* CARD 3: APP & SECURITY */}
        <View className="bg-surface-card border border-surface-border rounded-3xl p-5 shadow-sm shadow-content-primary/5 gap-3.5">
          <Text className="text-sm font-bold text-content-primary mb-0.5">
            Settings & Security
          </Text>

          {/* Notification Alerts */}
          <Pressable
            hitSlop={6}
            className="flex-row items-center justify-between active:opacity-75"
          >
            <View className="flex-row items-center gap-3">
              <View className="w-7 h-7 rounded-full bg-slate-100 items-center justify-center">
                <Bell size={14} color="#475569" />
              </View>
              <View>
                <Text className="text-xs font-bold text-content-primary">
                  Notifications
                </Text>
                <Text className="text-[11px] text-content-muted mt-0.5">
                  Push & email alerts
                </Text>
              </View>
            </View>
            <ChevronRight size={14} color="#94A3B8" />
          </Pressable>

          {/* Biometric Login with Real Native LocalAuthentication */}
          <Pressable
            onPress={handleToggleBiometric}
            hitSlop={6}
            className="flex-row items-center justify-between pt-3.5 border-t border-surface-border/70 active:opacity-75"
            accessibilityRole="switch"
            accessibilityState={{ checked: isBiometricEnabled }}
          >
            <View className="flex-row items-center gap-3">
              <View className="w-7 h-7 rounded-full bg-slate-100 items-center justify-center">
                <Fingerprint size={14} color="#475569" />
              </View>
              <View>
                <Text className="text-xs font-bold text-content-primary">
                  {biometricTypeLabel}
                </Text>
                <Text className="text-[11px] text-content-muted mt-0.5">
                  {isBiometricEnabled
                    ? `${biometricTypeLabel} enabled for quick sign-in`
                    : "Tap to enable biometric sign-in"}
                </Text>
              </View>
            </View>
            <Switch
              value={isBiometricEnabled}
              onValueChange={handleToggleBiometric}
              disabled={isTogglingBiometric}
              trackColor={{ false: "#E2E8F0", true: ThemeConfig.brand.primary }}
              thumbColor="#FFFFFF"
            />
          </Pressable>
        </View>

        {/* APP VERSION FOOTER */}
        <View className="items-center py-1">
          <Text className="text-[11px] font-mono text-content-muted">
            Work Hub Mobile v{Constants.expoConfig?.version || "1.0.0"}
          </Text>
        </View>

        {/* SIGN OUT ACTION */}
        <Pressable
          onPress={async () => {
            try {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
            } catch {}
            await logout();
            showToast("Signed out", "info");
          }}
          hitSlop={6}
          style={({ pressed }) => ({
            opacity: pressed ? 0.8 : 1,
          })}
          className="w-full py-4 rounded-2xl bg-white border border-rose-200/80 items-center justify-center flex-row gap-2 active:bg-rose-50 shadow-sm shadow-slate-900/5"
          accessibilityRole="button"
          accessibilityLabel="Log out"
        >
          <LogOut size={16} color="#DC2626" strokeWidth={2.2} />
          <Text className="text-sm font-bold text-rose-700">
            Sign Out of Account
          </Text>
        </Pressable>
      </Animated.ScrollView>

      {/* EDIT CONTACT & PHOTO BOTTOM SHEET (Swipe / Backdrop dismiss, no X button) */}
      <Modal
        visible={editSheetOpen}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setEditSheetOpen(false)}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          className="flex-1 justify-end"
        >
          <TouchableWithoutFeedback onPress={() => setEditSheetOpen(false)}>
            <View className="absolute inset-0 bg-black/45" />
          </TouchableWithoutFeedback>

          <View className="bg-surface-card border-t border-surface-border rounded-t-[32px] px-6 pt-3 pb-8 gap-4">
            <View className="w-full items-center pb-1">
              <View className="w-12 h-1.5 rounded-full bg-surface-border" />
            </View>

            <Text className="text-base font-bold text-content-primary">
              Update Contact & Photo
            </Text>

            <Pressable
              onPress={handlePickPhoto}
              className="flex-row items-center gap-3 p-3.5 rounded-2xl bg-slate-100 border border-surface-border active:opacity-80"
            >
              <Camera size={18} color="#0F172A" />
              <Text className="text-xs font-bold text-content-primary">
                {editAvatar ? "Change Profile Photo" : "Choose Profile Photo"}
              </Text>
            </Pressable>

            <View className="gap-1.5">
              <Text className="text-xs font-semibold text-content-secondary">
                Phone Number
              </Text>
              <TextInput
                value={editPhone}
                onChangeText={setEditPhone}
                placeholder="+95 9 123 456 789"
                keyboardType="phone-pad"
                className="px-4 py-3 rounded-2xl bg-white border border-surface-border text-sm text-content-primary"
              />
            </View>

            <View className="gap-1.5">
              <Text className="text-xs font-semibold text-content-secondary">
                Current Address
              </Text>
              <TextInput
                value={editAddress}
                onChangeText={setEditAddress}
                placeholder="No. 12, Pyay Road, Yangon"
                multiline
                className="px-4 py-3 rounded-2xl bg-white border border-surface-border text-sm text-content-primary min-h-[72px]"
              />
            </View>

            <Pressable
              onPress={handleSaveProfile}
              disabled={isSavingProfile}
              className="w-full py-4 rounded-2xl bg-brand-primary items-center justify-center active:opacity-85 mt-1"
            >
              <Text className="text-sm font-bold text-white">
                {isSavingProfile ? "Saving..." : "Save Changes"}
              </Text>
            </Pressable>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </SafeAreaView>
  );
}
