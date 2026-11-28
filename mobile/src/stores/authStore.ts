import { create } from 'zustand';
import { UserDto, UserRole, LoginRequestDto } from '../types';
import { authApi } from '../api/authApi';
import { API_BASE_URL, setOnAuthExpired } from '../api/client';
import { deregisterPushTokenAsync } from '../services/notifications';
import {
  clearSessionStorage,
  getAccessToken,
  getBiometricRefreshToken,
  removeBiometricAccount,
  rotateStoredBiometricToken,
  saveUserProfile,
  setSessionTokens,
  syncBiometricRefreshToken,
} from '../api/tokenStorage';

export type BiometricLoginResult =
  | { ok: true; user: UserDto }
  | {
      ok: false;
      reason: 'not_configured' | 'expired' | 'network' | 'unknown';
      message: string;
    };

interface AuthState {
  user: UserDto | null;
  token: string | null;
  role: UserRole;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;

  initializeAuth: () => Promise<void>;
  login: (req: LoginRequestDto) => Promise<boolean>;
  loginWithBiometrics: (userId: string) => Promise<BiometricLoginResult>;
  changePassword: (newPassword: string) => Promise<boolean>;
  updateProfile: (data: { phone?: string; currentAddress?: string; avatarUrl?: string }) => Promise<boolean>;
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
      const token = await getAccessToken();

      if (token) {
        // Pure Live Backend API: Validate session & fetch fresh profile
        try {
          const user = await authApi.getCurrentUser();
          const latestToken = (await getAccessToken()) || token;
          await saveUserProfile(user);
          set({
            token: latestToken,
            user,
            role: user.role,
            isAuthenticated: true,
            isLoading: false,
          });
          return;
        } catch {
          // Session expired or invalid token: clear only active session tokens
          await clearSessionStorage();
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

      await setSessionTokens(res.accessToken, res.refreshToken, res.user);
      // Update this user's biometric token only if they already opted in
      await syncBiometricRefreshToken(res.user, res.refreshToken);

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

  loginWithBiometrics: async (userId: string): Promise<BiometricLoginResult> => {
    const bioRefreshToken = await getBiometricRefreshToken(userId);
    if (!bioRefreshToken) {
      return {
        ok: false,
        reason: 'not_configured',
        message: 'Biometric login is not set up for this account yet.',
      };
    }

    try {
      set({ isLoading: true, error: null });
      const refreshed = await authApi.refreshToken(bioRefreshToken);

      await setSessionTokens(refreshed.accessToken, refreshed.refreshToken);
      if (refreshed.refreshToken) {
        await rotateStoredBiometricToken(userId, refreshed.refreshToken);
      }

      const user = await authApi.getCurrentUser();
      await saveUserProfile(user);
      if (refreshed.refreshToken) {
        await syncBiometricRefreshToken(user, refreshed.refreshToken);
      }

      set({
        user,
        role: user.role,
        token: refreshed.accessToken,
        isAuthenticated: true,
        isLoading: false,
      });
      return { ok: true, user };
    } catch (err: any) {
      const status = err?.response?.status;
      await clearSessionStorage();
      set({ isLoading: false });

      if (status === 401 || status === 403) {
        await removeBiometricAccount(userId);
        return {
          ok: false,
          reason: 'expired',
          message: 'Biometric session expired. Please sign in with your password.',
        };
      }

      if (!err?.response) {
        return {
          ok: false,
          reason: 'network',
          message: `Cannot reach ${API_BASE_URL}. Check your connection and try again.`,
        };
      }

      return {
        ok: false,
        reason: 'unknown',
        message:
          err?.response?.data?.message ||
          'Biometric sign in failed. Please sign in with your password.',
      };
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
        await saveUserProfile(updated);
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

  updateProfile: async (data) => {
    try {
      set({ isLoading: true, error: null });
      const res = await authApi.updateMe(data);
      const currentUser = get().user;
      if (currentUser) {
        const updated: UserDto = {
          ...currentUser,
          phone: res.profile.phone,
          currentAddress: res.profile.currentAddress,
          avatarUrl: res.profile.avatarUrl,
        };
        await saveUserProfile(updated);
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
          'Failed to update profile.',
      });
      return false;
    }
  },

  logout: async () => {
    try {
      await deregisterPushTokenAsync();
      await authApi.logout();
    } catch {
      // Proceed with local sign-out even if the network logout call fails
    } finally {
      await clearSessionStorage();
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

setOnAuthExpired(() => {
  useAuthStore.setState({
    user: null,
    token: null,
    isAuthenticated: false,
    role: 'Employee',
  });
});
