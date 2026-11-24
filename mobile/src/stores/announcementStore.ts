import { create } from "zustand";
import { Announcement } from "../types/home";
import { announcementsApi } from "../api/announcementsApi";

interface AnnouncementState {
  announcements: Announcement[];
  selectedAnnouncement: Announcement | null;
  isLoading: boolean;
  error: string | null;

  fetchAnnouncements: () => Promise<void>;
  setSelectedAnnouncement: (announcement: Announcement | null) => void;
  acknowledgeAnnouncement: (id: string) => Promise<void>;
}

export const useAnnouncementStore = create<AnnouncementState>((set, get) => ({
  announcements: [],
  selectedAnnouncement: null,
  isLoading: false,
  error: null,

  fetchAnnouncements: async () => {
    try {
      set({ isLoading: true, error: null });
      const list = await announcementsApi.getAnnouncements();
      if (list && Array.isArray(list)) {
        set({ announcements: list, isLoading: false });
      } else {
        set({ isLoading: false });
      }
    } catch (err: any) {
      set({
        isLoading: false,
        error: err?.message || "Failed to fetch announcements",
      });
    }
  },

  setSelectedAnnouncement: (announcement) => {
    set({ selectedAnnouncement: announcement });
  },

  acknowledgeAnnouncement: async (id: string) => {
    // Optimistic local update so unread indicator clears immediately
    set((state) => ({
      announcements: state.announcements.map((item) =>
        item.id === id ? { ...item, isRead: true } : item,
      ),
    }));

    try {
      await announcementsApi.markAsRead(id);
    } catch {
      // Background re-fetch on failure
      get().fetchAnnouncements();
    }
  },
}));
