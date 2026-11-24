import axios, { AxiosError, InternalAxiosRequestConfig } from "axios";
import * as SecureStore from "expo-secure-store";
import Constants from "expo-constants";
import { Platform } from "react-native";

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
      const token = await SecureStore.getItemAsync("access_token");
      if (token && config.headers) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Ignore secure store read failure on non-device / web
    }

    const fullUrl = `${config.baseURL || ""}${config.url || ""}`;

    return config;
  },
  (error) => {
    console.log("[API Request Error]", error);
    return Promise.reject(error);
  },
);

// Interceptor to handle responses and detailed logging
apiClient.interceptors.response.use(
  (response) => {
    return response;
  },
  async (error: AxiosError) => {
    const fullUrl = `${error.config?.baseURL || ""}${error.config?.url || ""}`;
    console.log(`[API Error] ❌ ${error.message} on ${fullUrl}`, {
      code: error.code,
      status: error.response?.status,
      data: error.response?.data,
    });

    const originalRequest = error.config as InternalAxiosRequestConfig & {
      _retry?: boolean;
    };

    if (error.response?.status === 401 && !originalRequest._retry) {
      originalRequest._retry = true;
      try {
        const refreshToken = await SecureStore.getItemAsync("refresh_token");
        if (refreshToken) {
          const res = await axios.post(`${API_BASE_URL}/auth/refresh-token`, {
            refreshToken,
          });
          const accessToken = res.data.accessToken;
          await SecureStore.setItemAsync("access_token", accessToken);

          if (originalRequest.headers) {
            originalRequest.headers.Authorization = `Bearer ${accessToken}`;
          }
          return apiClient(originalRequest);
        }
      } catch (refreshError) {
        await SecureStore.deleteItemAsync("access_token");
        await SecureStore.deleteItemAsync("refresh_token");
      }
    }
    return Promise.reject(error);
  },
);
