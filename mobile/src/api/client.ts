import axios, { AxiosError, InternalAxiosRequestConfig } from "axios";
import Constants from "expo-constants";
import { Platform } from "react-native";
import {
  clearSessionStorage,
  getAccessToken,
  getBiometricRefreshToken,
  getRefreshToken,
  getStoredUserProfile,
  removeBiometricAccount,
  setSessionTokens,
  syncBiometricRefreshToken,
} from "./tokenStorage";

// Smart resolution for the Fastify Node.js Web API URL
export function resolveApiBaseUrl(): string {
  // 1. Explicit override if provided in .env
  if (process.env.EXPO_PUBLIC_API_URL) {
    return process.env.EXPO_PUBLIC_API_URL;
  }

  // 2. Smart auto-detection via Expo Metro Bundler host
  // In Expo Go or development client, hostUri is "<pc-ip>:<metro-port>" (e.g. "192.168.1.4:8081")
  const hostUri =
    Constants.expoConfig?.hostUri ||
    (Constants as any).manifest2?.extra?.expoClient?.hostUri ||
    (Constants as any).manifest?.debuggerHost;

  const metroHost = hostUri ? hostUri.split(":")[0] : null;

  if (metroHost) {
    return `http://${metroHost}:5050/api`;
  }

  // 3. Platform fallbacks
  if (Platform.OS === "android") {
    return "http://10.0.2.2:5050/api";
  }
  return "http://localhost:5050/api";
}

export const API_BASE_URL = resolveApiBaseUrl();

let onAuthExpiredCallback: (() => void) | null = null;
let refreshPromise: Promise<string | null> | null = null;

/**
 * Registers a callback invoked when both access and refresh tokens expire
 * so the auth store can return the user cleanly to the login gate.
 */
export function setOnAuthExpired(callback: () => void): void {
  onAuthExpiredCallback = callback;
}

/**
 * Deduplicates concurrent 401 refresh calls so server-side refresh token
 * rotation never races across simultaneous requests.
 */
async function refreshAccessToken(): Promise<string | null> {
  if (!refreshPromise) {
    refreshPromise = (async () => {
      let hadRefreshToken = false;
      let attemptedRefreshToken: string | null = null;
      try {
        attemptedRefreshToken = await getRefreshToken();
        if (!attemptedRefreshToken) return null;
        hadRefreshToken = true;

        const baseUrl = resolveApiBaseUrl();
        const res = await axios.post(`${baseUrl}/auth/refresh-token`, {
          refreshToken: attemptedRefreshToken,
        });

        const accessToken: string | undefined = res.data?.accessToken;
        const newRefreshToken: string | undefined = res.data?.refreshToken;
        if (!accessToken) return null;

        await setSessionTokens(accessToken, newRefreshToken);

        if (newRefreshToken) {
          const currentProfile = await getStoredUserProfile();
          if (currentProfile) {
            await syncBiometricRefreshToken(currentProfile, newRefreshToken);
          }
        }
        return accessToken;
      } catch (err) {
        const status = (err as AxiosError)?.response?.status;
        if (status === 401 || status === 403) {
          const currentProfile = await getStoredUserProfile();
          if (currentProfile && attemptedRefreshToken) {
            const bioToken = await getBiometricRefreshToken(currentProfile.id);
            if (bioToken === attemptedRefreshToken) {
              await removeBiometricAccount(currentProfile.id);
            }
          }
        }
        await clearSessionStorage();
        if (hadRefreshToken) {
          onAuthExpiredCallback?.();
        }
        return null;
      } finally {
        refreshPromise = null;
      }
    })();
  }
  return refreshPromise;
}

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15000,
  headers: {
    "Content-Type": "application/json",
    Accept: "application/json",
    "x-client-platform": "mobile",
  },
});

// Interceptor to automatically attach JWT Bearer token and ensure fresh Base URL
apiClient.interceptors.request.use(
  async (config: InternalAxiosRequestConfig) => {
    // If baseURL is defaulting to 10.0.2.2 but metroHost is detected, update dynamically
    const currentBase = resolveApiBaseUrl();
    config.baseURL = currentBase;

    try {
      const token = await getAccessToken();
      if (token && config.headers) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Ignore secure store read failure on non-device / web
    }

    return config;
  },
  (error) => {
    console.log("[API Request Error]", error);
    return Promise.reject(error);
  },
);

// Interceptor to handle responses, silent single-flight token refresh, and detailed logging
apiClient.interceptors.response.use(
  (response) => {
    return response;
  },
  async (error: AxiosError) => {
    const originalRequest = error.config as
      | (InternalAxiosRequestConfig & { _retry?: boolean })
      | undefined;

    const requestUrl = originalRequest?.url || "";
    const isAuthEndpoint =
      requestUrl.includes("/auth/login") ||
      requestUrl.includes("/auth/refresh-token") ||
      requestUrl.includes("/auth/refresh");

    if (
      error.response?.status === 401 &&
      originalRequest &&
      !originalRequest._retry &&
      !isAuthEndpoint
    ) {
      originalRequest._retry = true;
      const newAccessToken = await refreshAccessToken();

      if (newAccessToken) {
        if (originalRequest.headers) {
          originalRequest.headers.Authorization = `Bearer ${newAccessToken}`;
        }
        return apiClient(originalRequest);
      }
    }

    const fullUrl = `${originalRequest?.baseURL || ""}${requestUrl}`;
    console.log(`[API Error] ❌ ${error.message} on ${fullUrl}`, {
      code: error.code,
      status: error.response?.status,
      data: error.response?.data,
    });

    return Promise.reject(error);
  },
);
