import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import * as SecureStore from 'expo-secure-store';
import Constants from 'expo-constants';
import { notificationsApi } from '../api/notificationsApi';

const PUSH_TOKEN_STORAGE_KEY = 'expo_push_token';
let lastRegisteredPushToken: string | null = null;

// 1. Configure foreground notification display behavior (guarded for Expo Go)
try {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: true,
    }),
  });
} catch {
  // Gracefully ignore in environments where handler registration is limited
}

/**
 * Requests push notification permissions from the OS, obtains the
 * ExpoPushToken, and registers it with the Work Hub Fastify backend.
 * Safely guarded for Expo Go on Android SDK 53+.
 */
export async function registerForPushNotificationsAsync(): Promise<string | null> {
  let token: string | null = null;

  try {
    // Android requires an explicit Notification Channel in production/dev builds
    if (Platform.OS === 'android') {
      try {
        await Notifications.setNotificationChannelAsync('default', {
          name: 'Default Work Hub Channel',
          importance: Notifications.AndroidImportance.MAX,
          vibrationPattern: [0, 250, 250, 250],
          lightColor: '#FF6700',
        });
      } catch (channelError) {
        // In Expo Go on Android SDK 53+, notification channels are disabled by the OS sandbox
        console.log('ℹ️ [PushNotifications] Notification channel skipped (Expo Go sandbox).');
      }
    }

    // Physical device check (emulators have limited push support)
    if (!Device.isDevice) {
      console.log('ℹ️ [PushNotifications] Push notifications require a physical device.');
    }

    const { status: existingStatus } = await Notifications.getPermissionsAsync();
    let finalStatus = existingStatus;

    if (existingStatus !== 'granted') {
      const { status } = await Notifications.requestPermissionsAsync();
      finalStatus = status;
    }

    if (finalStatus !== 'granted') {
      console.warn('⚠️ [PushNotifications] Permission not granted by user.');
      return null;
    }

    const projectId =
      Constants?.expoConfig?.extra?.eas?.projectId ??
      Constants?.easConfig?.projectId;

    const tokenData = await Notifications.getExpoPushTokenAsync(
      projectId ? { projectId } : undefined
    );
    token = tokenData.data;

    // Register with backend
    if (token) {
      const platformName = Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web';
      const deviceModel = Device.modelName || undefined;

      await notificationsApi.registerPushToken(token, platformName, deviceModel);
      lastRegisteredPushToken = token;
      await SecureStore.setItemAsync(PUSH_TOKEN_STORAGE_KEY, token).catch(() => {});
      console.log('✓ Registered Expo Push Token with backend:', token);
    }
  } catch (error: any) {
    console.log('ℹ️ [PushNotifications] Push token skipped or unavailable in this environment:', error.message);
  }

  return token;
}

/**
 * Deregisters the active device push token during logout while JWT auth is still active.
 */
export async function deregisterPushTokenAsync(): Promise<void> {
  try {
    const token =
      lastRegisteredPushToken ||
      (await SecureStore.getItemAsync(PUSH_TOKEN_STORAGE_KEY).catch(() => null));
    if (token) {
      await notificationsApi.deregisterPushToken(token);
      lastRegisteredPushToken = null;
      await SecureStore.deleteItemAsync(PUSH_TOKEN_STORAGE_KEY).catch(() => {});
    }
  } catch {
    // Best-effort cleanup so logout never blocks on network failures
  }
}

/**
 * Sets up foreground reception listeners and background tap listeners for deep linking.
 */
export function setupNotificationListeners(
  onNotificationTapped?: (actionRoute?: string, data?: any) => void
): () => void {
  try {
    const foregroundSubscription = Notifications.addNotificationReceivedListener(() => {
      // Notification banner displays automatically via setNotificationHandler
    });

    const responseSubscription = Notifications.addNotificationResponseReceivedListener((response) => {
      const data = response.notification.request.content.data as Record<string, any> | undefined;
      const actionRoute = typeof data?.actionRoute === 'string' ? data.actionRoute : undefined;

      if (onNotificationTapped) {
        onNotificationTapped(actionRoute, data);
      }
    });

    return () => {
      foregroundSubscription.remove();
      responseSubscription.remove();
    };
  } catch (err) {
    return () => {};
  }
}
