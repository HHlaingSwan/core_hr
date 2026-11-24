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

  changePassword: async (newPassword: string): Promise<void> => {
    await apiClient.post('/auth/change-password', { newPassword });
  },

  logout: async (): Promise<void> => {
    await apiClient.post('/auth/logout');
  },
};
