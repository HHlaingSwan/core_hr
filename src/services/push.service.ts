import { Expo, ExpoPushMessage, ExpoPushTicket } from "expo-server-sdk";
import { db } from "../db/index.js";
import { userDevices, notifications } from "../db/schema/notifications.js";
import { eq, inArray, and } from "drizzle-orm";

const expo = new Expo();

export interface SendNotificationOptions {
  orgId: string;
  recipientUserIds: string[];
  title: string;
  body: string;
  category?: "approvals" | "payroll" | "announcements" | "attendance" | "claims" | "general" | "social" | "entertainment";
  data?: Record<string, any>;
  persist?: boolean; // Default true. When false (e.g. joke/banter/entertainment), skips database table persistence.
}

export class PushService {
  /**
   * Low-level method to send a batch of push notifications to Expo servers.
   */
  async sendExpoPushBatch(messages: ExpoPushMessage[]): Promise<void> {
    if (messages.length === 0) return;

    // Filter valid tokens
    const validMessages = messages.filter((m) => {
      const token = typeof m.to === "string" ? m.to : m.to[0];
      return Expo.isExpoPushToken(token);
    });

    if (validMessages.length === 0) return;

    const chunks = expo.chunkPushNotifications(validMessages);

    for (const chunk of chunks) {
      try {
        const ticketChunk = await expo.sendPushNotificationsAsync(chunk);
        await this.handlePushTickets(ticketChunk, chunk);
      } catch (error: any) {
        console.error("❌ [PushService] Error sending push notification chunk:", error.message);
      }
    }
  }

  /**
   * Handles delivery tickets and automatically deactivates unregistered/stale device tokens.
   */
  private async handlePushTickets(tickets: ExpoPushTicket[], messages: ExpoPushMessage[]): Promise<void> {
    const invalidTokens: string[] = [];

    for (let i = 0; i < tickets.length; i++) {
      const ticket = tickets[i];
      if (ticket.status === "error") {
        console.warn(`⚠️ [PushService] Delivery error: ${ticket.message} (${ticket.details?.error})`);
        if (ticket.details?.error === "DeviceNotRegistered") {
          const rawTo = messages[i]?.to;
          const tokenStr = typeof rawTo === "string" ? rawTo : rawTo?.[0];
          if (tokenStr) {
            invalidTokens.push(tokenStr);
          }
        }
      }
    }

    if (invalidTokens.length > 0) {
      try {
        await db
          .update(userDevices)
          .set({ isActive: false })
          .where(inArray(userDevices.token, invalidTokens));
        console.log(`✓ [PushService] Deactivated ${invalidTokens.length} unregistered device tokens.`);
      } catch (err: any) {
        console.warn("[PushService] Failed to deactivate invalid tokens:", err.message);
      }
    }
  }

  /**
   * High-level notification dispatcher.
   * Handles dual-mode persistence (official vs ephemeral banter) and device push delivery.
   */
  async dispatch(options: SendNotificationOptions): Promise<{ storedCount: number; pushDispatchedCount: number }> {
    const { orgId, recipientUserIds, title, body, category = "general", data = {}, persist = true } = options;

    if (!recipientUserIds || recipientUserIds.length === 0) {
      return { storedCount: 0, pushDispatchedCount: 0 };
    }

    let storedCount = 0;

    // 1. Dual-Mode Storage:
    // Only store in database if persist !== false (Important HR events).
    // Ephemeral jokes/fun banter (persist: false) bypass database storage completely.
    if (persist) {
      try {
        const rowsToInsert = recipientUserIds.map((userId) => ({
          orgId,
          userId,
          category,
          title,
          body,
          data,
          isRead: false,
        }));

        await db.insert(notifications).values(rowsToInsert);
        storedCount = rowsToInsert.length;
      } catch (dbErr: any) {
        console.error("❌ [PushService] Failed to persist notifications to database:", dbErr.message);
      }
    } else {
      console.log(`ℹ️ [PushService] Ephemeral notification - skipping database persistence for "${title}".`);
    }

    // 2. Fetch active device tokens for the target recipients
    const activeDevices = await db
      .select({
        token: userDevices.token,
        userId: userDevices.userId,
      })
      .from(userDevices)
      .where(
        and(
          inArray(userDevices.userId, recipientUserIds),
          eq(userDevices.isActive, true)
        )
      );

    if (activeDevices.length === 0) {
      return { storedCount, pushDispatchedCount: 0 };
    }

    // 3. Prepare Expo push messages
    const pushMessages: ExpoPushMessage[] = activeDevices.map((d) => ({
      to: d.token,
      sound: "default",
      channelId: "default",
      title,
      body,
      data: {
        ...data,
        category,
        userId: d.userId,
      },
      priority: "high",
    }));

    // Send push notifications
    await this.sendExpoPushBatch(pushMessages);

    return {
      storedCount,
      pushDispatchedCount: pushMessages.length,
    };
  }
}

export const pushService = new PushService();
