import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, desc, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { announcements, announcementReads } from "../../db/schema/announcements.js";
import { users } from "../../db/schema/users.js";
import { authenticate, authorizeRoleOrPermission } from "../../middleware/auth.js";
import { cacheService } from "../../services/cache.service.js";
import { queueService } from "../../services/queue.service.js";

export const announcementsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // Public or Authenticated (Scoped by orgId if available, with single-pass leftJoin for read status)
  app.get<{
    Querystring: { limit?: number; offset?: number };
  }>("/", async (request, reply) => {
    let currentUserId: string | null = null;
    let orgId: string | null = null;

    try {
      await request.jwtVerify();
      currentUserId = (request.user as any)?.userId;
      orgId = (request.user as any)?.orgId;
    } catch {
      // Allow unauthenticated reading as fallback
    }

    const limit = Math.min(Math.max(1, Number(request.query?.limit) || 50), 100);
    const offset = Math.max(0, Number(request.query?.offset) || 0);

    const conditions = [eq(announcements.status, "Published")];
    if (orgId) {
      conditions.push(eq(announcements.orgId, orgId));
    }

    // High performance single-pass query with LEFT JOIN on announcementReads
    const results = await db
      .select({
        id: announcements.id,
        authorityGroup: announcements.authorityGroup,
        authorityCode: announcements.authorityCode,
        directiveNo: announcements.directiveNo,
        title: announcements.title,
        summary: announcements.summary,
        fullBody: announcements.fullBody,
        date: announcements.date,
        issuer: announcements.issuer,
        priority: announcements.priority,
        createdAt: announcements.createdAt,
        isRead: currentUserId
          ? sql<boolean>`${announcementReads.id} is not null`
          : sql<boolean>`false`,
      })
      .from(announcements)
      .leftJoin(
        announcementReads,
        currentUserId
          ? and(
              eq(announcementReads.announcementId, announcements.id),
              eq(announcementReads.userId, currentUserId)
            )
          : sql`false`
      )
      .where(and(...conditions))
      .orderBy(desc(announcements.createdAt))
      .limit(limit)
      .offset(offset);

    return reply.send(results);
  });

  // Mark as read
  app.post<{
    Params: { id: string };
  }>("/:id/read", { preHandler: [authenticate] }, async (request, reply) => {
    const { id } = request.params;
    const userId = request.user.userId;

    const [existing] = await db
      .select()
      .from(announcementReads)
      .where(and(eq(announcementReads.announcementId, id), eq(announcementReads.userId, userId)))
      .limit(1);

    if (!existing) {
      await db.insert(announcementReads).values({
        announcementId: id,
        userId,
      });
    }

    return reply.send({ success: true, message: "Announcement marked as read" });
  });

  // Publish New Directive / Announcement (Admin/HR) with Redis invalidation & Push Broadcast
  app.post<{
    Body: {
      authorityGroup: string;
      authorityCode: string;
      directiveNo: string;
      title: string;
      summary: string;
      fullBody: string;
      priority?: "Standard" | "Urgent";
    };
  }>("/", { preHandler: [authenticate, authorizeRoleOrPermission(["admin", "hr", "director", "c_level"], ["announcements:manage"])] }, async (request, reply) => {
    const { orgId } = request.user;
    const body = request.body;

    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    const [created] = await db
      .insert(announcements)
      .values({
        orgId,
        authorityGroup: body.authorityGroup,
        authorityCode: body.authorityCode,
        directiveNo: body.directiveNo,
        title: body.title,
        summary: body.summary,
        fullBody: body.fullBody,
        date: new Date().toISOString().split("T")[0],
        issuer: request.user.email || "HR Authority",
        priority: body.priority || "Standard",
        status: "Published",
      })
      .returning();

    // 1. Invalidate announcements cache in Redis
    await cacheService.invalidatePattern("omni:announcements:*");

    // 2. Broadcast persistent official push notification to all organization members
    const orgUsers = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.orgId, orgId), eq(users.active, true)));

    const recipientIds = orgUsers.map((u) => u.id);
    if (recipientIds.length > 0) {
      await queueService.enqueue({
        orgId,
        recipientUserIds: recipientIds,
        title: `📢 New Directive: ${created.title}`,
        body: created.summary,
        category: "announcements",
        data: { actionRoute: "/inbox", targetId: created.id },
        persist: true, // Official record saved to inbox
      });
    }

    return reply.status(201).send(created);
  });
};
