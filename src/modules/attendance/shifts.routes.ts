import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, asc } from "drizzle-orm";
import { db } from "../../db/index.js";
import { shifts } from "../../db/schema/attendance.js";
import { authorizeRoleOrPermission } from "../../middleware/auth.js";
import { DEFAULT_SHIFT_CONFIG } from "./attendance.helpers.js";

export const shiftsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // 1e. Get Organization Shifts & Default Fixed Shift Config
  app.get("/shifts", async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }
    const orgShifts = await db.select().from(shifts).where(eq(shifts.orgId, orgId));
    const defaultShift = orgShifts.find((s) => s.isDefault) || {
      id: null,
      orgId,
      name: "Standard Office Shift",
      startTime: DEFAULT_SHIFT_CONFIG.startTime,
      endTime: DEFAULT_SHIFT_CONFIG.endTime,
      gracePeriodMinutes: DEFAULT_SHIFT_CONFIG.gracePeriodMinutes,
      halfDayThresholdMinutes: DEFAULT_SHIFT_CONFIG.halfDayThresholdMinutes,
      workingDays: DEFAULT_SHIFT_CONFIG.workingDays,
      isDefault: true,
      breakMinutes: 60,
    };
    return reply.send({ defaultShift, shifts: orgShifts });
  });

  // 1f. Update Organization Default Fixed Shift & Grace Period
  app.put<{
    Body: {
      name?: string;
      startTime: string;
      endTime: string;
      gracePeriodMinutes: number;
      halfDayThresholdMinutes: number;
      workingDays: string[];
      breakMinutes?: number;
    };
  }>(
    "/shifts/default",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const body = request.body || {};
      if (!body.startTime || !body.endTime) {
        return reply.status(400).send({ message: "startTime and endTime are required" });
      }

      const [existingDefault] = await db
        .select()
        .from(shifts)
        .where(and(eq(shifts.orgId, orgId), eq(shifts.isDefault, true)))
        .limit(1);

      const payload = {
        name: body.name?.trim() || "Standard Office Shift",
        startTime: body.startTime,
        endTime: body.endTime,
        gracePeriodMinutes: Math.max(0, Number(body.gracePeriodMinutes) || 0),
        halfDayThresholdMinutes: Math.max(15, Number(body.halfDayThresholdMinutes) || 120),
        workingDays: Array.isArray(body.workingDays) && body.workingDays.length > 0
          ? body.workingDays
          : DEFAULT_SHIFT_CONFIG.workingDays,
        breakMinutes: Math.max(0, Number(body.breakMinutes) || 60),
        isDefault: true,
      };

      if (existingDefault) {
        const [updated] = await db
          .update(shifts)
          .set(payload)
          .where(eq(shifts.id, existingDefault.id))
          .returning();
        return reply.send(updated);
      }

      const [created] = await db
        .insert(shifts)
        .values({ orgId, ...payload })
        .returning();
      return reply.status(201).send(created);
    },
  );

  // 1g. Create a Shift
  app.post<{
    Body: {
      name: string;
      startTime: string;
      endTime: string;
      gracePeriodMinutes?: number;
      halfDayThresholdMinutes?: number;
      workingDays?: string[];
      breakMinutes?: number;
      isDefault?: boolean;
    };
  }>(
    "/shifts",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const body = request.body || {};
      if (!body.name?.trim() || !body.startTime || !body.endTime) {
        return reply.status(400).send({ message: "name, startTime, and endTime are required" });
      }

      const existingShifts = await db
        .select({ id: shifts.id })
        .from(shifts)
        .where(eq(shifts.orgId, orgId))
        .limit(1);

      const shouldBeDefault = Boolean(body.isDefault) || existingShifts.length === 0;

      const created = await db.transaction(async (tx) => {
        if (shouldBeDefault) {
          await tx.update(shifts).set({ isDefault: false }).where(eq(shifts.orgId, orgId));
        }
        const [inserted] = await tx
          .insert(shifts)
          .values({
            orgId,
            name: body.name.trim(),
            startTime: body.startTime,
            endTime: body.endTime,
            gracePeriodMinutes: Math.max(0, Number(body.gracePeriodMinutes) ?? 15),
            halfDayThresholdMinutes: Math.max(15, Number(body.halfDayThresholdMinutes) ?? 120),
            workingDays:
              Array.isArray(body.workingDays) && body.workingDays.length > 0
                ? body.workingDays
                : DEFAULT_SHIFT_CONFIG.workingDays,
            breakMinutes: Math.max(0, Number(body.breakMinutes) ?? 60),
            isDefault: shouldBeDefault,
          })
          .returning();
        return inserted;
      });

      return reply.status(201).send(created);
    },
  );

  // 1h. Update a Shift by ID
  app.put<{
    Params: { id: string };
    Body: {
      name?: string;
      startTime?: string;
      endTime?: string;
      gracePeriodMinutes?: number;
      halfDayThresholdMinutes?: number;
      workingDays?: string[];
      breakMinutes?: number;
      isDefault?: boolean;
    };
  }>(
    "/shifts/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { id } = request.params;
      const body = request.body || {};

      const [existing] = await db
        .select()
        .from(shifts)
        .where(and(eq(shifts.id, id), eq(shifts.orgId, orgId)))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ message: "Shift not found" });
      }

      const updated = await db.transaction(async (tx) => {
        if (body.isDefault) {
          await tx.update(shifts).set({ isDefault: false }).where(eq(shifts.orgId, orgId));
        }
        const [row] = await tx
          .update(shifts)
          .set({
            name: body.name?.trim() || existing.name,
            startTime: body.startTime || existing.startTime,
            endTime: body.endTime || existing.endTime,
            gracePeriodMinutes:
              body.gracePeriodMinutes !== undefined
                ? Math.max(0, Number(body.gracePeriodMinutes) || 0)
                : existing.gracePeriodMinutes,
            halfDayThresholdMinutes:
              body.halfDayThresholdMinutes !== undefined
                ? Math.max(15, Number(body.halfDayThresholdMinutes) || 120)
                : existing.halfDayThresholdMinutes,
            workingDays:
              Array.isArray(body.workingDays) && body.workingDays.length > 0
                ? body.workingDays
                : existing.workingDays,
            breakMinutes:
              body.breakMinutes !== undefined
                ? Math.max(0, Number(body.breakMinutes) || 0)
                : existing.breakMinutes,
            isDefault: body.isDefault !== undefined ? Boolean(body.isDefault) : existing.isDefault,
          })
          .where(and(eq(shifts.id, id), eq(shifts.orgId, orgId)))
          .returning();
        return row;
      });

      return reply.send(updated);
    },
  );

  // 1i. Delete a Shift by ID
  app.delete<{ Params: { id: string } }>(
    "/shifts/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { id } = request.params;

      const [existing] = await db
        .select()
        .from(shifts)
        .where(and(eq(shifts.id, id), eq(shifts.orgId, orgId)))
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ message: "Shift not found" });
      }
      if (existing.isDefault) {
        return reply.status(400).send({ message: "Cannot delete the default shift. Set another shift as default first." });
      }

      await db.delete(shifts).where(and(eq(shifts.id, id), eq(shifts.orgId, orgId)));
      return reply.send({ message: "Shift deleted", id });
    },
  );
};
