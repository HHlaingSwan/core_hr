import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, desc } from "drizzle-orm";
import { db } from "../../db/index.js";
import { payslips, payslipItems } from "../../db/schema/payroll.js";
import { authenticate, hasRoleOrPermission } from "../../middleware/auth.js";

export const payrollRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.addHook("preHandler", authenticate);

  // Get user payslips summary (Paginated, latest first)
  app.get<{
    Querystring: { limit?: number; offset?: number };
  }>("/payslips", async (request, reply) => {
    const userId = request.user.userId;
    const limit = Math.min(Math.max(1, Number(request.query?.limit) || 24), 100);
    const offset = Math.max(0, Number(request.query?.offset) || 0);

    const list = await db
      .select()
      .from(payslips)
      .where(eq(payslips.userId, userId))
      .orderBy(desc(payslips.payDate))
      .limit(limit)
      .offset(offset);

    const mapped = list.map((p) => ({
      id: p.id,
      month: p.month,
      year: p.year,
      monthName: p.monthName,
      payDate: p.payDate,
      grossEarnings: parseFloat(p.grossEarnings),
      totalDeductions: parseFloat(p.totalDeductions),
      netPay: parseFloat(p.netPay),
      currency: p.currency,
      status: p.status as "Paid" | "Processing" | "Held",
    }));

    return reply.send(mapped);
  });

  // Get payslip detail (Protected with BOLA / IDOR ownership validation)
  app.get<{
    Params: { id: string };
  }>("/payslips/:id", async (request, reply) => {
    const { id } = request.params;
    const { userId, orgId } = request.user;
    const isStaffOrAdmin = await hasRoleOrPermission(
      userId,
      ["admin", "payroll", "finance", "hr", "director", "c_level", "org_admin"],
      ["payroll:process", "employees:salary:view"],
      { isJwtOrgAdmin: Boolean(request.user.isOrgAdmin) }
    );

    const conditions = [eq(payslips.id, id)];
    if (orgId) {
      conditions.push(eq(payslips.orgId, orgId));
    }
    // Enforce ownership: Non-admins can strictly only fetch their own payslips
    if (!isStaffOrAdmin || (request.user.role === "employee" && !request.user.isOrgAdmin)) {
      conditions.push(eq(payslips.userId, userId));
    }

    const [payslip] = await db
      .select()
      .from(payslips)
      .where(and(...conditions))
      .limit(1);

    if (!payslip) {
      return reply.status(404).send({ message: "Payslip not found or access denied" });
    }

    const items = await db
      .select()
      .from(payslipItems)
      .where(eq(payslipItems.payslipId, payslip.id));

    const earnings = items
      .filter((i) => i.category === "Earning")
      .map((i) => ({ name: i.name, amount: parseFloat(i.amount), category: "Earning" as const }));

    const deductions = items
      .filter((i) => i.category === "Deduction")
      .map((i) => ({ name: i.name, amount: parseFloat(i.amount), category: "Deduction" as const }));

    return reply.send({
      id: payslip.id,
      month: payslip.month,
      year: payslip.year,
      monthName: payslip.monthName,
      payDate: payslip.payDate,
      grossEarnings: parseFloat(payslip.grossEarnings),
      totalDeductions: parseFloat(payslip.totalDeductions),
      netPay: parseFloat(payslip.netPay),
      currency: payslip.currency,
      status: payslip.status as "Paid" | "Processing" | "Held",
      earnings,
      deductions,
      bankName: payslip.bankName || "KBZ Bank",
      bankAccountMasked: payslip.bankAccountMasked || "•••• •••• •••• 6789",
      taxNumberMasked: payslip.taxNumberMasked || "T-9876-MM",
      downloadUrl: payslip.downloadUrl || undefined,
    });
  });
};
