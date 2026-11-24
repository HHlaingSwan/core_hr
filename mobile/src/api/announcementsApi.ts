import { apiClient } from './client';
import { Announcement } from '../types/home';

export const announcementsApi = {
  getAnnouncements: async (): Promise<Announcement[]> => {
    const response = await apiClient.get<Announcement[]>('/announcements');
    return response.data;
  },

  markAsRead: async (id: string): Promise<void> => {
    await apiClient.post(`/announcements/${id}/read`);
  },
};
