import { apiClient } from './client';
import { AuthResponseDto, LoginRequestDto, UserDto } from '../types';

export const authApi = {
  login: async (req: LoginRequestDto): Promise<AuthResponseDto> => {
    const response = await apiClient.post<AuthResponseDto>('/auth/login', {
      email: req.email,
      password: req.password,
      client: 'mobile',
    });
    return response.data;
  },

  getCurrentUser: async (): Promise<UserDto> => {
    const response = await apiClient.get<UserDto>('/auth/me');
    return response.data;
  },

  refreshToken: async (
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> => {
    const response = await apiClient.post<{
      accessToken: string;
      refreshToken: string;
      expiresIn: number;
    }>('/auth/refresh-token', { refreshToken });
    return response.data;
  },

  changePassword: async (newPassword: string): Promise<void> => {
    await apiClient.post('/auth/change-password', { newPassword });
  },

  updateMe: async (data: {
    phone?: string;
    currentAddress?: string;
    avatarUrl?: string;
  }): Promise<{ message: string; profile: { id: string; phone: string; currentAddress: string; avatarUrl?: string } }> => {
    const response = await apiClient.patch('/auth/me', data);
    return response.data;
  },

  logout: async (): Promise<void> => {
    await apiClient.post('/auth/logout');
  },
};
