import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { authenticate } from "../../middleware/auth.js";
import { branchesRoutes } from "./branches.routes.js";
import { shiftsRoutes } from "./shifts.routes.js";
import { punchesRoutes } from "./punches.routes.js";
import { approvalsRoutes } from "./approvals.routes.js";
import { adminRecordsRoutes } from "./admin-records.routes.js";
import { monthlyReportRoutes } from "./monthly-report.routes.js";
import { calendarRoutes } from "./calendar.routes.js";

export const attendanceRoutes: FastifyPluginAsync = async (
  app: FastifyInstance,
) => {
  app.addHook("preHandler", authenticate);

  await app.register(branchesRoutes);
  await app.register(shiftsRoutes);
  await app.register(punchesRoutes);
  await app.register(approvalsRoutes);
  await app.register(adminRecordsRoutes);
  await app.register(monthlyReportRoutes);
  await app.register(calendarRoutes);
};
