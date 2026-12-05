import { FastifyInstance } from "fastify";
import { and, asc, eq, ilike, ne } from "drizzle-orm";
import { db } from "../../db/index.js";
import { departments, users } from "../../db/schema/users.js";
import { officeLocations } from "../../db/schema/attendance.js";
import { authenticate, authorizeRoleOrPermission } from "../../middleware/auth.js";

export async function departmentsRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/", async (request, reply) => {
    const orgId = request.user?.orgId;
    if (!orgId) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
    const rows = await db
      .select({
        id: departments.id,
        name: departments.name,
        code: departments.code,
        branchId: departments.branchId,
        branchName: officeLocations.name,
        parentDepartmentId: departments.parentDepartmentId,
        leadId: departments.leadId,
        createdAt: departments.createdAt,
      })
      .from(departments)
      .leftJoin(officeLocations, eq(departments.branchId, officeLocations.id))
      .where(eq(departments.orgId, orgId))
      .orderBy(asc(departments.name));

    return { departments: rows };
  });

  app.post("/", { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["employees:manage"])] }, async (request, reply) => {
    const orgId = request.user?.orgId;
    if (!orgId) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const body = (request.body ?? {}) as { name?: string; code?: string; branchId?: string | null };
    const name = body.name?.trim();
    const branchId = body.branchId?.trim() || null;
    if (!name) {
      return reply.status(400).send({ error: "Department name is required" });
    }
    if (!branchId) {
      return reply.status(400).send({ error: "Office location (branchId) is required" });
    }

    const [branch] = await db
      .select({ id: officeLocations.id, name: officeLocations.name })
      .from(officeLocations)
      .where(and(eq(officeLocations.id, branchId), eq(officeLocations.orgId, orgId)))
      .limit(1);

    if (!branch) {
      return reply.status(400).send({ error: "Selected office location does not belong to your organization" });
    }

    const rawCode = (body.code?.trim() || name.slice(0, 4)).toUpperCase().replace(/[^A-Z0-9_-]/g, "");
    const code = rawCode || "DEPT";

    const [existing] = await db
      .select({ id: departments.id })
      .from(departments)
      .where(and(eq(departments.orgId, orgId), eq(departments.branchId, branch.id), ilike(departments.name, name)))
      .limit(1);

    if (existing) {
      return reply.status(409).send({ error: "Department already exists in this office location" });
    }

    const [created] = await db
      .insert(departments)
      .values({
        orgId,
        branchId: branch.id,
        name,
        code,
      })
      .returning({
        id: departments.id,
        name: departments.name,
        code: departments.code,
        branchId: departments.branchId,
        parentDepartmentId: departments.parentDepartmentId,
        leadId: departments.leadId,
        createdAt: departments.createdAt,
      });

    return reply.status(201).send({
      department: {
        ...created,
        branchName: branch.name,
      },
    });
  });

  app.put<{
    Params: { id: string };
    Body: { name?: string; code?: string; branchId?: string };
  }>(
    "/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["employees:manage"])] },
    async (request, reply) => {
      const orgId = request.user?.orgId;
      if (!orgId) {
        return reply.status(401).send({ error: "Unauthorized" });
      }

      const { id } = request.params;
      const body = request.body ?? {};
      const name = body.name?.trim();
      const branchId = body.branchId?.trim();

      const [existingDept] = await db
        .select()
        .from(departments)
        .where(and(eq(departments.id, id), eq(departments.orgId, orgId)))
        .limit(1);

      if (!existingDept) {
        return reply.status(404).send({ error: "Department not found" });
      }

      if (!name) {
        return reply.status(400).send({ error: "Department name is required" });
      }
      if (!branchId) {
        return reply.status(400).send({ error: "Office location (branchId) is required" });
      }

      const [branch] = await db
        .select({ id: officeLocations.id, name: officeLocations.name })
        .from(officeLocations)
        .where(and(eq(officeLocations.id, branchId), eq(officeLocations.orgId, orgId)))
        .limit(1);

      if (!branch) {
        return reply.status(400).send({ error: "Selected office location does not belong to your organization" });
      }

      const rawCode = (body.code?.trim() || name.slice(0, 4)).toUpperCase().replace(/[^A-Z0-9_-]/g, "");
      const code = rawCode || existingDept.code || "DEPT";

      const [duplicate] = await db
        .select({ id: departments.id })
        .from(departments)
        .where(
          and(
            eq(departments.orgId, orgId),
            eq(departments.branchId, branch.id),
            ilike(departments.name, name),
            ne(departments.id, id),
          ),
        )
        .limit(1);

      if (duplicate) {
        return reply.status(409).send({ error: "Department already exists in this office location" });
      }

      const [updated] = await db
        .update(departments)
        .set({
          name,
          code,
          branchId: branch.id,
        })
        .where(and(eq(departments.id, id), eq(departments.orgId, orgId)))
        .returning({
          id: departments.id,
          name: departments.name,
          code: departments.code,
          branchId: departments.branchId,
          parentDepartmentId: departments.parentDepartmentId,
          leadId: departments.leadId,
          createdAt: departments.createdAt,
        });

      if (existingDept.name !== name) {
        await db
          .update(users)
          .set({ departmentName: name })
          .where(and(eq(users.orgId, orgId), eq(users.departmentId, id)));
      }

      return reply.send({
        department: {
          ...updated,
          branchName: branch.name,
        },
      });
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["employees:manage"])] },
    async (request, reply) => {
      const orgId = request.user?.orgId;
      if (!orgId) {
        return reply.status(401).send({ error: "Unauthorized" });
      }

      const { id } = request.params;
      const [deleted] = await db
        .delete(departments)
        .where(and(eq(departments.id, id), eq(departments.orgId, orgId)))
        .returning({ id: departments.id });

      if (!deleted) {
        return reply.status(404).send({ error: "Department not found" });
      }

      await db
        .update(users)
        .set({ departmentName: null })
        .where(and(eq(users.orgId, orgId), eq(users.departmentId, id)));

      return reply.send({ message: "Department deleted", id: deleted.id });
    },
  );
}
