import { create } from 'zustand';
import * as SecureStore from 'expo-secure-store';
import { UserDto, UserRole, LoginRequestDto } from '../types';
import { authApi } from '../api/authApi';
import { API_BASE_URL } from '../api/client';

interface AuthState {
  user: UserDto | null;
  token: string | null;
  role: UserRole;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;

  initializeAuth: () => Promise<void>;
  login: (req: LoginRequestDto) => Promise<boolean>;
  changePassword: (newPassword: string) => Promise<boolean>;
  logout: () => Promise<void>;
  clearError: () => void;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  token: null,
  role: 'Employee',
  isAuthenticated: false,
  isLoading: false,
  error: null,

  initializeAuth: async () => {
    try {
      set({ isLoading: true });
      const token = await SecureStore.getItemAsync('access_token');

      if (token) {
        // Pure Live Backend API: Validate session & fetch fresh profile
        try {
          const user = await authApi.getCurrentUser();
          await SecureStore.setItemAsync('user_profile', JSON.stringify(user));
          set({
            token,
            user,
            role: user.role,
            isAuthenticated: true,
            isLoading: false,
          });
          return;
        } catch {
          // Session expired or invalid token
          await SecureStore.deleteItemAsync('access_token');
          await SecureStore.deleteItemAsync('refresh_token');
          await SecureStore.deleteItemAsync('user_profile');
        }
      }

      // No token or expired: unauthenticated initial state
      set({
        user: null,
        token: null,
        role: 'Employee',
        isAuthenticated: false,
        isLoading: false,
      });
    } catch {
      set({ isLoading: false, isAuthenticated: false });
    }
  },

  login: async (req: LoginRequestDto) => {
    try {
      set({ isLoading: true, error: null });
      const res = await authApi.login(req);

      await SecureStore.setItemAsync('access_token', res.accessToken);
      await SecureStore.setItemAsync('refresh_token', res.refreshToken);
      await SecureStore.setItemAsync('user_profile', JSON.stringify(res.user));

      set({
        user: res.user,
        role: res.user.role,
        token: res.accessToken,
        isAuthenticated: true,
        isLoading: false,
      });
      return true;
    } catch (err: any) {
      const targetUrl = API_BASE_URL;
      const detailedError =
        err?.response?.data?.message ||
        (err?.message === 'Network Error'
          ? `Network Error: Cannot reach ${targetUrl}`
          : err?.message) ||
        'Login failed. Please check your credentials.';

      console.error('[authStore] Login failed:', detailedError, err);

      set({
        isLoading: false,
        error: detailedError,
      });
      return false;
    }
  },

  changePassword: async (newPassword: string) => {
    try {
      set({ isLoading: true, error: null });
      await authApi.changePassword(newPassword);
      const currentUser = get().user;
      if (currentUser) {
        const updated: UserDto = {
          ...currentUser,
          mustChangePassword: false,
        };
        delete updated.tempPassword;
        await SecureStore.setItemAsync('user_profile', JSON.stringify(updated));
        set({ user: updated, isLoading: false });
      } else {
        set({ isLoading: false });
      }
      return true;
    } catch (err: any) {
      set({
        isLoading: false,
        error:
          err?.response?.data?.message ||
          err?.message ||
          'Failed to change password.',
      });
      return false;
    }
  },

  logout: async () => {
    try {
      await authApi.logout();
      await SecureStore.deleteItemAsync('access_token');
      await SecureStore.deleteItemAsync('refresh_token');
      await SecureStore.deleteItemAsync('user_profile');
    } catch {
      // Ignore secure store cleanup errors
    }
    set({
      user: null,
      token: null,
      isAuthenticated: false,
      role: 'Employee',
    });
  },

  clearError: () => set({ error: null }),
}));
