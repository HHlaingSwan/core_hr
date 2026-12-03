import { FastifyInstance } from "fastify";
import { and, asc, eq, ilike } from "drizzle-orm";
import { db } from "../../db";
import { departments } from "../../db/schema/users";
import { authenticate, authorizeRoleOrPermission } from "../../middleware/auth";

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
        parentDepartmentId: departments.parentDepartmentId,
        leadId: departments.leadId,
        createdAt: departments.createdAt,
      })
      .from(departments)
      .where(eq(departments.orgId, orgId))
      .orderBy(asc(departments.name));

    return { departments: rows };
  });

  app.post("/", { preHandler: [authorizeRoleOrPermission(["admin", "hr"], ["employees:manage"])] }, async (request, reply) => {
    const orgId = request.user?.orgId;
    if (!orgId) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const body = (request.body ?? {}) as { name?: string; code?: string };
    const name = body.name?.trim();
    if (!name) {
      return reply.status(400).send({ error: "Department name is required" });
    }
    const rawCode = (body.code?.trim() || name.slice(0, 4)).toUpperCase().replace(/[^A-Z0-9_-]/g, "");
    const code = rawCode || "DEPT";

    const [existing] = await db
      .select({ id: departments.id })
      .from(departments)
      .where(and(eq(departments.orgId, orgId), ilike(departments.name, name)))
      .limit(1);

    if (existing) {
      return reply.status(409).send({ error: "Department already exists" });
    }

    const [created] = await db
      .insert(departments)
      .values({
        orgId,
        name,
        code,
      })
      .returning({
        id: departments.id,
        name: departments.name,
        code: departments.code,
        parentDepartmentId: departments.parentDepartmentId,
        leadId: departments.leadId,
        createdAt: departments.createdAt,
      });

    return reply.status(201).send({ department: created });
  });
}
