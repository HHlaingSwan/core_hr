import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, desc, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { notifications, userDevices } from "../../db/schema/notifications.js";
import { users } from "../../db/schema/users.js";
import { authenticate, authorizePermission } from "../../middleware/auth.js";
import { queueService } from "../../services/queue.service.js";

export const notificationsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.addHook("preHandler", authenticate);

  // 1. Register or update device push token
  app.post<{
    Body: {
      token: string;
      platform?: "ios" | "android" | "web";
      deviceName?: string;
    };
  }>("/push-token", async (request, reply) => {
    const { userId, orgId } = request.user;
    const { token, platform = "android", deviceName } = request.body || {};

    if (!token) {
      return reply.status(400).send({ message: "token is required" });
    }

    if (!orgId) {
      return reply.status(400).send({ message: "User is not associated with an organization" });
    }

    // Check if token already registered
    const [existing] = await db
      .select({ id: userDevices.id })
      .from(userDevices)
      .where(eq(userDevices.token, token))
      .limit(1);

    if (existing) {
      await db
        .update(userDevices)
        .set({
          userId,
          orgId,
          platform,
          deviceName,
          isActive: true,
          lastUsedAt: new Date(),
        })
        .where(eq(userDevices.id, existing.id));
    } else {
      await db.insert(userDevices).values({
        userId,
        orgId,
        token,
        platform,
        deviceName,
        isActive: true,
        lastUsedAt: new Date(),
      });
    }

    return reply.send({ success: true, message: "Push token registered successfully" });
  });

  // 2. Deregister device push token (e.g. on logout)
  app.delete<{
    Body: { token: string };
  }>("/push-token", async (request, reply) => {
    const { token } = request.body || {};
    if (!token) {
      return reply.status(400).send({ message: "token is required" });
    }

    await db
      .update(userDevices)
      .set({ isActive: false })
      .where(eq(userDevices.token, token));

    return reply.send({ success: true, message: "Push token deregistered" });
  });

  // 3. Get User's In-App Inbox Notifications (Paginated with Unread Count)
  app.get<{
    Querystring: {
      category?: string;
      unreadOnly?: string;
      limit?: number;
      offset?: number;
    };
  }>("/", async (request, reply) => {
    const userId = request.user.userId;
    const { category, unreadOnly } = request.query || {};

    const limit = Math.min(Math.max(1, Number(request.query?.limit) || 30), 100);
    const offset = Math.max(0, Number(request.query?.offset) || 0);

    const conditions = [eq(notifications.userId, userId)];

    if (category) {
      conditions.push(eq(notifications.category, category));
    }
    if (unreadOnly === "true") {
      conditions.push(eq(notifications.isRead, false));
    }

    // High performance total/unread counts + page list in parallel
    const [[counts], list] = await Promise.all([
      db
        .select({
          total: sql<number>`count(*)::int`,
          unreadCount: sql<number>`count(case when ${notifications.isRead} = false then 1 end)::int`,
        })
        .from(notifications)
        .where(eq(notifications.userId, userId)),
      db
        .select()
        .from(notifications)
        .where(and(...conditions))
        .orderBy(desc(notifications.createdAt))
        .limit(limit)
        .offset(offset),
    ]);

    return reply.send({
      unreadCount: counts?.unreadCount || 0,
      total: counts?.total || 0,
      limit,
      offset,
      notifications: list,
    });
  });

  // 4. Mark single notification as read
  app.patch<{
    Params: { id: string };
  }>("/:id/read", async (request, reply) => {
    const { id } = request.params;
    const userId = request.user.userId;

    const [updated] = await db
      .update(notifications)
      .set({
        isRead: true,
        readAt: new Date(),
      })
      .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
      .returning();

    if (!updated) {
      return reply.status(404).send({ message: "Notification not found or access denied" });
    }

    return reply.send({ success: true, notification: updated });
  });

  // 5. Mark all notifications as read for current user
  app.patch("/read-all", async (request, reply) => {
    const userId = request.user.userId;

    await db
      .update(notifications)
      .set({
        isRead: true,
        readAt: new Date(),
      })
      .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));

    return reply.send({ success: true, message: "All notifications marked as read" });
  });

  // 6. Web Dashboard Broadcast API (Guarded by strict 'notifications:send' permission)
  app.post<{
    Body: {
      title: string;
      body: string;
      recipientUserIds?: string[];
      category?: "approvals" | "payroll" | "announcements" | "attendance" | "claims" | "general" | "social" | "entertainment";
      persist?: boolean; // When false: delivers live push to mobile, but completely skips database storage!
      data?: Record<string, any>;
    };
  }>("/send", { preHandler: [authorizePermission("notifications:send")] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    const {
      title,
      body,
      recipientUserIds,
      category = "general",
      persist = true,
      data = {},
    } = request.body || {};

    if (!title || !body) {
      return reply.status(400).send({ message: "title and body are required" });
    }

    let targetIds: string[] = [];

    // If specific recipients provided, use them; otherwise broadcast to all active org members
    if (recipientUserIds && recipientUserIds.length > 0) {
      targetIds = recipientUserIds;
    } else {
      const orgUsers = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.orgId, orgId), eq(users.active, true)));
      targetIds = orgUsers.map((u) => u.id);
    }

    if (targetIds.length === 0) {
      return reply.send({ success: true, message: "No active recipients found", recipientCount: 0 });
    }

    // Sender attribution (protects against anonymous impersonation)
    const senderName = request.user.name || "A coworker";
    const senderId = request.user.userId;
    const payloadData = {
      ...data,
      senderId,
      senderName,
    };

    const displayTitle = persist ? title : `${title} (from ${senderName})`;

    // Enqueue to background BullMQ queue / push dispatcher
    await queueService.enqueue({
      orgId,
      recipientUserIds: targetIds,
      title: displayTitle,
      body,
      category,
      persist, // true = stored in DB; false = ephemeral joke/banter!
      data: payloadData,
    });

    return reply.send({
      success: true,
      message: persist
        ? "Notification persisted and queued for push delivery"
        : "Ephemeral push notification queued (not stored in database)",
      recipientCount: targetIds.length,
      isEphemeral: !persist,
    });
  });
};
