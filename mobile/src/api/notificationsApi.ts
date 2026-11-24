import { apiClient } from './client';

export interface NotificationDto {
  id: string;
  category: 'approvals' | 'payroll' | 'announcements' | 'attendance' | 'claims' | 'general' | 'social';
  title: string;
  body: string;
  data?: {
    actionRoute?: string;
    targetId?: string;
    type?: string;
    [key: string]: any;
  } | null;
  isRead: boolean;
  readAt?: string | null;
  createdAt: string;
}

export interface NotificationsResponseDto {
  unreadCount: number;
  total: number;
  limit: number;
  offset: number;
  notifications: NotificationDto[];
}

export const notificationsApi = {
  getNotifications: async (params?: {
    category?: string;
    unreadOnly?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<NotificationsResponseDto> => {
    const response = await apiClient.get<NotificationsResponseDto>('/notifications', {
      params: {
        ...params,
        unreadOnly: params?.unreadOnly ? 'true' : undefined,
      },
    });
    return response.data;
  },

  markAsRead: async (id: string): Promise<void> => {
    await apiClient.patch(`/notifications/${id}/read`);
  },

  markAllAsRead: async (): Promise<void> => {
    await apiClient.patch('/notifications/read-all');
  },

  registerPushToken: async (
    token: string,
    platform: string = 'android',
    deviceName?: string
  ): Promise<void> => {
    await apiClient.post('/notifications/push-token', {
      token,
      platform,
      deviceName,
    });
  },

  deregisterPushToken: async (token: string): Promise<void> => {
    await apiClient.delete('/notifications/push-token', {
      data: { token },
    });
  },
};
