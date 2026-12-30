import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, desc, ne, sql, or, isNull, inArray, lte, gte, notInArray } from "drizzle-orm";
import { db } from "../../db/index.js";
import { leaveBalances, leaveRequests, leaveAuditLogs, publicHolidays, leavePolicies } from "../../db/schema/leaves.js";
import { attendanceAuditLogs, officeLocations } from "../../db/schema/attendance.js";
import { users } from "../../db/schema/users.js";
import {
  authenticate,
  authorizeRoleOrPermission,
  getUserEffectivePermissions,
  hasAnyEffectivePermission,
} from "../../middleware/auth.js";
import { cacheService } from "../../services/cache.service.js";
import { queueService } from "../../services/queue.service.js";

function isGenderAllowedLeaveType(leaveType: string, gender?: string | null): boolean {
  const g = (gender || "").trim().toLowerCase();
  const lt = leaveType.trim().toLowerCase();
  if (g === "male" && lt === "maternity") return false;
  if (g === "female" && lt === "paternity") return false;
  return true;
}

function canonicalLeaveTypeKey(raw?: string | null): string {
  const k = (raw || "").trim().toLowerCase();
  if (k === "annual" || k === "earned") return "annual";
  if (k === "sick" || k === "medical") return "medical";
  if (k === "study" || k === "exam") return "exam";
  return k;
}

function leaveTypeSqlCandidates(raw?: string | null): string[] | null {
  const trimmed = (raw || "").trim().toLowerCase();
  if (!trimmed || trimmed === "all") return null;
  const canon = canonicalLeaveTypeKey(trimmed);
  if (canon === "annual") return ["annual", "earned"];
  if (canon === "medical") return ["sick", "medical"];
  if (canon === "exam") return ["study", "exam"];
  return [canon];
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

interface LeaveBalanceSummaryItem {
  leaveType: string;
  allocatedDays: number;
  usedDays: number;
  pendingDays: number;
  carriedOverDays: number;
  availableDays: number;
}

function buildUserBalanceIndex(rows: Array<typeof leaveBalances.$inferSelect>) {
  const byUserAndType = new Map<string, LeaveBalanceSummaryItem>();
  const byUserAll = new Map<string, LeaveBalanceSummaryItem[]>();

  for (const b of rows) {
    const allocated = parseFloat(b.allocatedDays) || 0;
    const used = parseFloat(b.usedDays) || 0;
    const pending = parseFloat(b.pendingDays) || 0;
    const carriedOver = parseFloat(b.carriedOverDays) || 0;
    const available = Math.max(0, Number((allocated + carriedOver - used - pending).toFixed(2)));
    const item: LeaveBalanceSummaryItem = {
      leaveType: b.leaveType,
      allocatedDays: Number((allocated + carriedOver).toFixed(2)),
      usedDays: Number(used.toFixed(2)),
      pendingDays: Number(pending.toFixed(2)),
      carriedOverDays: Number(carriedOver.toFixed(2)),
      availableDays: available,
    };

    const key = `${b.userId}:${canonicalLeaveTypeKey(b.leaveType)}`;
    byUserAndType.set(key, item);

    const list = byUserAll.get(b.userId) ?? [];
    list.push(item);
    byUserAll.set(b.userId, list);
  }

  return { byUserAndType, byUserAll };
}

// Exclude Saturdays, Sundays, and Myanmar Gazette Public Holidays from leave deduction
function calculateWorkingDays(
  startDateStr: string,
  endDateStr: string,
  holidayDates: Set<string>
): number {
  const start = new Date(startDateStr);
  const end = new Date(endDateStr);
  let workingDays = 0;

  const cur = new Date(start);
  while (cur <= end) {
    const dayOfWeek = cur.getDay(); // 0 = Sun, 6 = Sat
    const dateStr = cur.toISOString().split("T")[0];

    // Exclude Saturday (6) and Sunday (0) and statutory public holidays
    if (dayOfWeek !== 0 && dayOfWeek !== 6 && !holidayDates.has(dateStr)) {
      workingDays++;
    }

    cur.setDate(cur.getDate() + 1);
  }

  return workingDays;
}

function sanitizeAuditText(raw: string | null | undefined, maxLen = 280): string | null {
  if (!raw) return null;
  const redacted = raw
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/(password|secret|token)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (!redacted) return null;
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}...` : redacted;
}

async function fetchUnifiedTenantAuditLogs(
  orgId: string,
  query?: { limit?: number; search?: string }
) {
  const rawLimit = Number(query?.limit);
  const limit =
    Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200
      ? rawLimit
      : 100;
  const searchRaw = query?.search?.trim() || "";
  const searchPattern = searchRaw ? `%${escapeLikePattern(searchRaw)}%` : "";

  const rows = await db.execute<{
    id: string;
    request_id: string | null;
    request_code: string | null;
    actor_id: string | null;
    actor_name: string;
    actor_role: string;
    action: string;
    severity: string;
    from_status: string | null;
    to_status: string | null;
    comment: string | null;
    created_at: Date | string;
  }>(sql`
    WITH unified AS (
      SELECT
        l.id::text AS id,
        l.request_id::text AS request_id,
        lr.code AS request_code,
        l.actor_id::text AS actor_id,
        COALESCE(u.name, 'System Actor') AS actor_name,
        COALESCE(u.role, 'employee') AS actor_role,
        l.action AS action,
        CASE
          WHEN l.action IN ('HR_OVERRIDE_APPROVE', 'HR_OVERRIDE_REJECT') THEN 'sensitive'
          ELSE 'info'
        END AS severity,
        l.from_status AS from_status,
        l.to_status AS to_status,
        COALESCE(NULLIF(l.comment, ''), CONCAT('Leave ', COALESCE(lr.code, ''), ' ', l.action)) AS comment,
        l.created_at::timestamptz AS created_at
      FROM leave_audit_logs l
      LEFT JOIN users u ON u.id = l.actor_id
      LEFT JOIN leave_requests lr ON lr.id = l.request_id
      WHERE l.org_id = ${orgId}::uuid

      UNION ALL

      SELECT
        a.id::text AS id,
        NULL::text AS request_id,
        a.action AS request_code,
        a.actor_id::text AS actor_id,
        COALESCE(u.name, 'Employee') AS actor_name,
        COALESCE(u.role, 'employee') AS actor_role,
        a.action AS action,
        CASE
          WHEN a.action = 'MOCK_GPS_BLOCKED' OR COALESCE(a.severity, '') IN ('warning', 'critical') THEN 'warning'
          ELSE COALESCE(a.severity, 'info')
        END AS severity,
        NULL::text AS from_status,
        CASE WHEN a.action = 'MOCK_GPS_BLOCKED' THEN 'BLOCKED' ELSE NULL END AS to_status,
        COALESCE(NULLIF(a.comment, ''), CONCAT('Attendance ', a.action, COALESCE(' for ' || tu.name, ''))) AS comment,
        a.created_at::timestamptz AS created_at
      FROM attendance_audit_logs a
      LEFT JOIN users u ON u.id = a.actor_id
      LEFT JOIN users tu ON tu.id = a.target_user_id
      WHERE a.org_id = ${orgId}::uuid

      UNION ALL

      SELECT
        ac.id::text AS id,
        NULL::text AS request_id,
        UPPER(COALESCE(ac.module, 'SYSTEM')) AS request_code,
        ac.actor_id::text AS actor_id,
        COALESCE(u.name, ac.actor_email, 'System Actor') AS actor_name,
        COALESCE(u.role, ac.actor_role, 'employee') AS actor_role,
        ac.action AS action,
        CASE
          WHEN ac.status_code = 403
            OR ac.action IN ('UNAUTHORIZED_ACCESS_BLOCKED', 'UNAUTHORIZED_ROUTE_BLOCKED', 'ACCESS_DENIED')
            OR (COALESCE(u.role, ac.actor_role, '') = 'employee' AND ac.action LIKE 'click:%' AND (ac.action LIKE '%permission%' OR ac.action LIKE '%role%' OR ac.action LIKE '%audit%' OR ac.action LIKE '%payroll%' OR ac.action LIKE '%delete%' OR ac.action LIKE '%override%'))
          THEN 'warning'
          ELSE COALESCE(ac.sensitivity, 'sensitive')
        END AS severity,
        NULL::text AS from_status,
        CASE
          WHEN ac.status_code = 403 OR ac.action IN ('UNAUTHORIZED_ACCESS_BLOCKED', 'UNAUTHORIZED_ROUTE_BLOCKED', 'ACCESS_DENIED') THEN 'BLOCKED (403)'
          WHEN ac.status_code IS NOT NULL AND ac.status_code >= 400 THEN CONCAT('HTTP ', ac.status_code::text)
          WHEN ac.module IS NOT NULL THEN UPPER(ac.module)
          ELSE 'RECORDED'
        END AS to_status,
        COALESCE(NULLIF(ac.button_label, ''), NULLIF(ac.page_path, ''), ac.action) AS comment,
        ac.created_at::timestamptz AS created_at
      FROM activity_logs ac
      LEFT JOIN users u ON u.id = ac.actor_id
      WHERE ac.org_id = ${orgId}::uuid
        AND (
          ac.status_code = 403
          OR ac.action IN ('UNAUTHORIZED_ACCESS_BLOCKED', 'UNAUTHORIZED_ROUTE_BLOCKED', 'ACCESS_DENIED')
          OR (
            COALESCE(ac.http_method, 'POST') NOT IN ('GET', 'HEAD', 'OPTIONS')
            AND ac.action NOT LIKE 'GET %'
            AND ac.action NOT LIKE 'HEAD %'
          )
        )
    )
    SELECT
      id,
      request_id,
      request_code,
      actor_id,
      actor_name,
      actor_role,
      action,
      severity,
      from_status,
      to_status,
      comment,
      created_at
    FROM unified
    WHERE (
      ${searchPattern}::text = ''
      OR actor_name ILIKE ${searchPattern} ESCAPE '\\'
      OR action ILIKE ${searchPattern} ESCAPE '\\'
      OR COALESCE(comment, '') ILIKE ${searchPattern} ESCAPE '\\'
      OR COALESCE(request_code, '') ILIKE ${searchPattern} ESCAPE '\\'
    )
    ORDER BY created_at DESC
    LIMIT ${limit}
  `);

  const auditLogs = rows.map((r) => ({
    id: r.id,
    requestId: r.request_id,
    requestCode: sanitizeAuditText(r.request_code, 64),
    actorId: r.actor_id,
    actorName: sanitizeAuditText(r.actor_name, 120) || "System Actor",
    actorRole: sanitizeAuditText(r.actor_role, 40) || "employee",
    action: sanitizeAuditText(r.action, 120) || "SYSTEM_EVENT",
    severity: r.severity,
    fromStatus: sanitizeAuditText(r.from_status, 80),
    toStatus: sanitizeAuditText(r.to_status, 80),
    comment: sanitizeAuditText(r.comment, 280),
    timestamp:
      r.created_at instanceof Date
        ? r.created_at.toISOString()
        : new Date(r.created_at).toISOString(),
  }));

  return {
    count: auditLogs.length,
    auditLogs,
  };
}

export const auditLogsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.get<{ Querystring: { limit?: number; search?: string } }>(
    "/audit-logs",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission([], ["audit:view"]),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const payload = await fetchUnifiedTenantAuditLogs(orgId, request.query);
      return reply.send(payload);
    }
  );
};
export const leavesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {

  app.addHook("preHandler", authenticate);

  // 1. Get user leave balances (Cache-Aside via Redis with 15-min TTL)
  app.get("/balances", async (request, reply) => {
    const userId = request.user.userId;
    const cacheKey = `omni:leaves:balances:${userId}`;

    const mapped = await cacheService.getOrSet(
      cacheKey,
      async () => {
        const balances = await db
          .select()
          .from(leaveBalances)
          .where(and(eq(leaveBalances.userId, userId), eq(leaveBalances.year, new Date().getFullYear())));

        return balances.map((b) => {
          const allocated = parseFloat(b.allocatedDays);
          const used = parseFloat(b.usedDays);
          const pending = parseFloat(b.pendingDays);
          const carriedOver = parseFloat(b.carriedOverDays);
          const available = Math.max(0, allocated + carriedOver - used - pending);
          return {
            leaveType: b.leaveType,
            allocatedDays: allocated,
            usedDays: used,
            pendingDays: pending,
            carriedOverDays: carriedOver,
            availableDays: available,
          };
        });
      },
      900 // 15-minute TTL
    );

    return reply.send(mapped);
  });

  // 2. Get user own requests
  app.get("/my-requests", async (request, reply) => {
    const userId = request.user.userId;

    const requests = await db
      .select({
        req: leaveRequests,
        user: {
          id: users.id,
          name: users.name,
          employeeCode: users.employeeCode,
        },
      })
      .from(leaveRequests)
      .innerJoin(users, eq(leaveRequests.userId, users.id))
      .where(eq(leaveRequests.userId, userId))
      .orderBy(desc(leaveRequests.appliedOn));

    const mapped = requests.map(({ req, user }) => ({
      id: req.id,
      code: req.code,
      version: req.version,
      employeeId: user.id,
      employeeName: user.name,
      employeeCode: user.employeeCode,
      leaveType: req.leaveType,
      startDate: req.startDate,
      endDate: req.endDate,
      daysCount: parseFloat(req.daysCount),
      isHalfDay: req.isHalfDay,
      halfDayPeriod: req.halfDayPeriod || undefined,
      reason: req.reason,
      status:
        req.status === "pending_manager"
          ? "Pending"
          : req.status === "approved"
          ? "Approved"
          : "Rejected",
      appliedOn: req.appliedOn.toISOString().split("T")[0],
      managerComment: req.managerComment || undefined,
      attachmentUrl: req.attachmentUrl || undefined,
      hrOverrideReason: req.hrOverrideReason || undefined,
    }));

    return reply.send(mapped);
  });

  // 3. Get pending approvals (100% SQL-filtered by status, leaveType, search, and waterfall scope)
  app.get<{
    Querystring: {
      status?: string;
      leaveType?: string;
      search?: string;
    };
  }>("/pending-approvals", async (request, reply) => {
    const { userId, orgId } = request.user;

    const effective = await getUserEffectivePermissions(userId, request);
    const isHrOrAdmin = hasAnyEffectivePermission(effective, ["leaves:override"]);
    const canSeeBalanceDetails =
      effective.isOrgAdmin ||
      hasAnyEffectivePermission(effective, ["leaves:records", "leaves:override"]);

    const statusParam = (request.query?.status || "pending").trim().toLowerCase();
    const conditions = [ne(leaveRequests.userId, userId)];

    if (statusParam === "approved") {
      conditions.push(eq(leaveRequests.status, "approved"));
    } else if (statusParam === "rejected") {
      conditions.push(inArray(leaveRequests.status, ["rejected", "cancelled"]));
    } else if (statusParam === "all") {
      conditions.push(ne(leaveRequests.status, "draft"));
    } else {
      conditions.push(inArray(leaveRequests.status, ["pending_manager", "pending_hr"]));
    }

    if (orgId) {
      conditions.push(eq(leaveRequests.orgId, orgId));
    }
    if (!isHrOrAdmin) {
      conditions.push(eq(leaveRequests.approverId, userId));
    }

    const typeCandidates = leaveTypeSqlCandidates(request.query?.leaveType);
    if (typeCandidates) {
      conditions.push(inArray(sql<string>`lower(${leaveRequests.leaveType})`, typeCandidates));
    }

    const searchRaw = request.query?.search?.trim();
    if (searchRaw) {
      const pattern = `%${escapeLikePattern(searchRaw)}%`;
      conditions.push(
        sql`(
          ${users.name} ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(${users.employeeCode}, '') ILIKE ${pattern} ESCAPE '\\'
          OR COALESCE(NULLIF(TRIM(${users.departmentName}), ''), 'General') ILIKE ${pattern} ESCAPE '\\'
          OR ${leaveRequests.code} ILIKE ${pattern} ESCAPE '\\'
          OR ${leaveRequests.leaveType} ILIKE ${pattern} ESCAPE '\\'
          OR ${leaveRequests.reason} ILIKE ${pattern} ESCAPE '\\'
        )`
      );
    }

    const requests = await db
      .select({
        req: leaveRequests,
        user: {
          id: users.id,
          name: users.name,
          employeeCode: users.employeeCode,
          departmentName: users.departmentName,
          avatarUrl: users.avatarUrl,
          gender: users.gender,
        },
      })
      .from(leaveRequests)
      .innerJoin(users, eq(leaveRequests.userId, users.id))
      .where(and(...conditions))
      .orderBy(desc(leaveRequests.appliedOn));

    const userIds = Array.from(new Set(requests.map((r) => r.user.id)));
    const currentYear = new Date().getFullYear();
    const balances =
      userIds.length > 0
        ? await db
            .select()
            .from(leaveBalances)
            .where(and(inArray(leaveBalances.userId, userIds), eq(leaveBalances.year, currentYear)))
        : [];
    const { byUserAndType, byUserAll } = buildUserBalanceIndex(balances);

    const mapped = requests.map(({ req, user }) => {
      const matchedBalance = byUserAndType.get(`${user.id}:${canonicalLeaveTypeKey(req.leaveType)}`);
      const rowStatus =
        req.status === "approved"
          ? "Approved"
          : req.status === "rejected" || req.status === "cancelled"
            ? "Rejected"
            : "Pending";
      return {
        id: req.id,
        code: req.code,
        version: req.version,
        employeeId: user.id,
        employeeName: user.name,
        employeeCode: user.employeeCode,
        department: user.departmentName || "General",
        avatarUrl: user.avatarUrl || null,
        leaveType: req.leaveType,
        startDate: req.startDate,
        endDate: req.endDate,
        daysCount: parseFloat(req.daysCount),
        remainingBalance: matchedBalance ? matchedBalance.availableDays : null,
        allocatedDays: canSeeBalanceDetails && matchedBalance ? matchedBalance.allocatedDays : null,
        usedDays: canSeeBalanceDetails && matchedBalance ? matchedBalance.usedDays : null,
        employeeBalances: canSeeBalanceDetails
          ? (byUserAll.get(user.id) ?? []).filter((b) =>
              isGenderAllowedLeaveType(b.leaveType, user.gender)
            )
          : undefined,
        isHalfDay: req.isHalfDay,
        halfDayPeriod: req.halfDayPeriod || undefined,
        reason: req.reason,
        status: rowStatus,
        appliedOn: req.appliedOn.toISOString().split("T")[0],
        approverId: req.approverId,
        canDirectApprove: req.approverId === userId,
        isEmergencyOverride: isHrOrAdmin && req.approverId !== userId,
      };
    });

    return reply.send(mapped);
  });

  // 3b. Organization Leave Records Ledger (100% SQL-filtered)
  app.get<{
    Querystring: {
      year?: string;
      month?: string;
      status?: string;
      leaveType?: string;
      department?: string;
      search?: string;
    };
  }>(
    "/records",
    {
      preHandler: [authorizeRoleOrPermission([], ["leaves:records"])],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }

      const now = new Date();
      const curYear = now.getFullYear();
      const curMonth = now.getMonth() + 1;
      const todayIso = `${curYear}-${String(curMonth).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const curMonthStart = `${curYear}-${String(curMonth).padStart(2, "0")}-01`;
      const curMonthEnd = new Date(Date.UTC(curYear, curMonth, 0)).toISOString().split("T")[0];

      const parsedYear = Number(request.query?.year);
      const targetYear =
        Number.isInteger(parsedYear) && parsedYear >= 2000 && parsedYear <= 2100
          ? parsedYear
          : curYear;

      const parsedMonth = request.query?.month ? Number(request.query.month) : null;
      const validMonth =
        parsedMonth !== null && Number.isInteger(parsedMonth) && parsedMonth >= 1 && parsedMonth <= 12
          ? parsedMonth
          : null;

      const rangeStart = validMonth
        ? `${targetYear}-${String(validMonth).padStart(2, "0")}-01`
        : `${targetYear}-01-01`;
      const rangeEnd = validMonth
        ? new Date(Date.UTC(targetYear, validMonth, 0)).toISOString().split("T")[0]
        : `${targetYear}-12-31`;

      const statusParam = (request.query?.status || "approved").trim().toLowerCase();
      const conditions = [
        eq(leaveRequests.orgId, orgId),
        ne(leaveRequests.status, "draft"),
        lte(leaveRequests.startDate, rangeEnd),
        gte(leaveRequests.endDate, rangeStart),
      ];

      if (statusParam === "approved") {
        conditions.push(eq(leaveRequests.status, "approved"));
      } else if (statusParam === "pending") {
        conditions.push(inArray(leaveRequests.status, ["pending_manager", "pending_hr"]));
      } else if (statusParam === "rejected") {
        conditions.push(inArray(leaveRequests.status, ["rejected", "cancelled"]));
      }

      const typeCandidates = leaveTypeSqlCandidates(request.query?.leaveType);
      if (typeCandidates) {
        conditions.push(inArray(sql<string>`lower(${leaveRequests.leaveType})`, typeCandidates));
      }

      const deptFilter = request.query?.department?.trim();
      if (deptFilter && deptFilter.toLowerCase() !== "all") {
        conditions.push(
          sql`lower(COALESCE(NULLIF(TRIM(${users.departmentName}), ''), 'General')) = ${deptFilter.toLowerCase()}`
        );
      }

      const searchRaw = request.query?.search?.trim();
      if (searchRaw) {
        const pattern = `%${escapeLikePattern(searchRaw)}%`;
        conditions.push(
          sql`(
            ${users.name} ILIKE ${pattern} ESCAPE '\\'
            OR COALESCE(${users.employeeCode}, '') ILIKE ${pattern} ESCAPE '\\'
            OR COALESCE(NULLIF(TRIM(${users.departmentName}), ''), 'General') ILIKE ${pattern} ESCAPE '\\'
            OR ${leaveRequests.code} ILIKE ${pattern} ESCAPE '\\'
          )`
        );
      }

      const [rows, deptRows, summaryRows] = await Promise.all([
        db
          .select({
            req: leaveRequests,
            user: {
              id: users.id,
              name: users.name,
              employeeCode: users.employeeCode,
              departmentName: users.departmentName,
              designation: users.designation,
              avatarUrl: users.avatarUrl,
              gender: users.gender,
            },
          })
          .from(leaveRequests)
          .innerJoin(users, eq(leaveRequests.userId, users.id))
          .where(and(...conditions))
          .orderBy(desc(leaveRequests.startDate), desc(leaveRequests.appliedOn)),
        db.execute<{ dept: string }>(sql`
          SELECT DISTINCT COALESCE(NULLIF(TRIM(u.department_name), ''), 'General') AS dept
          FROM leave_requests lr
          INNER JOIN users u ON u.id = lr.user_id
          WHERE lr.org_id = ${orgId} AND lr.status <> 'draft'
          ORDER BY dept ASC
        `),
        db.execute<{
          this_month_employees: number;
          this_month_days: number;
          on_leave_today: number;
        }>(sql`
          SELECT
            COUNT(DISTINCT CASE WHEN lr.status = 'approved' AND lr.start_date <= ${curMonthEnd}::date AND lr.end_date >= ${curMonthStart}::date THEN lr.user_id END)::int AS this_month_employees,
            COALESCE(SUM(CASE WHEN lr.status = 'approved' AND lr.start_date <= ${curMonthEnd}::date AND lr.end_date >= ${curMonthStart}::date THEN lr.days_count ELSE 0 END), 0)::float8 AS this_month_days,
            COUNT(DISTINCT CASE WHEN lr.status = 'approved' AND lr.start_date <= ${todayIso}::date AND lr.end_date >= ${todayIso}::date THEN lr.user_id END)::int AS on_leave_today
          FROM leave_requests lr
          WHERE lr.org_id = ${orgId}
        `),
      ]);

      const userIds = Array.from(new Set(rows.map((r) => r.user.id)));
      const approverIds = Array.from(
        new Set(rows.map((r) => r.req.approverId).filter((v): v is string => Boolean(v)))
      );

      const [balances, approverRows] = await Promise.all([
        userIds.length > 0
          ? db
              .select()
              .from(leaveBalances)
              .where(and(inArray(leaveBalances.userId, userIds), eq(leaveBalances.year, targetYear)))
          : Promise.resolve([]),
        approverIds.length > 0
          ? db
              .select({ id: users.id, name: users.name })
              .from(users)
              .where(inArray(users.id, approverIds))
          : Promise.resolve([]),
      ]);

      const { byUserAndType, byUserAll } = buildUserBalanceIndex(balances);
      const approverNameById = new Map(approverRows.map((a) => [a.id, a.name]));

      const records = rows.map(({ req, user }) => {
        const matchedBalance = byUserAndType.get(`${user.id}:${canonicalLeaveTypeKey(req.leaveType)}`);
        return {
          id: req.id,
          code: req.code,
          version: req.version,
          employeeId: user.id,
          employeeName: user.name,
          employeeCode: user.employeeCode,
          departmentName: user.departmentName || "General",
          designation: user.designation || null,
          avatarUrl: user.avatarUrl || null,
          leaveType: req.leaveType,
          startDate: req.startDate,
          endDate: req.endDate,
          daysCount: parseFloat(req.daysCount),
          isHalfDay: req.isHalfDay,
          halfDayPeriod: req.halfDayPeriod || null,
          reason: req.reason,
          status: req.status,
          approverId: req.approverId || null,
          approverName: req.approverId ? (approverNameById.get(req.approverId) ?? null) : null,
          appliedOn: req.appliedOn.toISOString(),
          remainingBalance: matchedBalance ? matchedBalance.availableDays : null,
          allocatedDays: matchedBalance ? matchedBalance.allocatedDays : null,
          usedDays: matchedBalance ? matchedBalance.usedDays : null,
          employeeBalances: (byUserAll.get(user.id) ?? []).filter((b) =>
            isGenderAllowedLeaveType(b.leaveType, user.gender)
          ),
        };
      });

      const statsRow = summaryRows[0];
      return reply.send({
        year: targetYear,
        departments: deptRows.map((d) => d.dept).filter(Boolean),
        summary: {
          thisMonthEmployees: Number(statsRow?.this_month_employees ?? 0),
          thisMonthDays: Number(Number(statsRow?.this_month_days ?? 0).toFixed(2)),
          onLeaveToday: Number(statsRow?.on_leave_today ?? 0),
        },
        records,
      });
    }
  );

  // 4. Create Leave Request (Waterfall N+1 Auto-Routing + Holiday Exclusion)
  app.post<{
    Body: {
      leaveType: string;
      startDate: string;
      endDate: string;
      isHalfDay: boolean;
      halfDayPeriod?: string;
      reason: string;
      attachmentUrl?: string;
    };
  }>("/", async (request, reply) => {
    const { userId, orgId } = request.user;
    const body = request.body;

    if (!body.leaveType || !body.startDate || !body.endDate || !body.reason) {
      return reply.status(400).send({ message: "leaveType, startDate, endDate, and reason are required" });
    }
    if (body.endDate < body.startDate) {
      return reply.status(400).send({ message: "End date cannot be earlier than start date." });
    }
    if (body.isHalfDay && body.startDate !== body.endDate) {
      return reply.status(400).send({ message: "Half-day leave can only be requested for a single day." });
    }
    const normalizedType = body.leaveType.toLowerCase();
    const canonicalTypes: Record<string, string> = {
      earned: "Annual", annual: "Annual", medical: "Sick", sick: "Sick",
      casual: "Casual", unpaid: "Unpaid", maternity: "Maternity",
      paternity: "Paternity", compassionate: "Compassionate", study: "Study",
    };
    const canonicalType = canonicalTypes[normalizedType];
    if (!canonicalType) return reply.status(400).send({ message: "Unknown leave type" });

    const [[user], orgHolidays, policyMatch] = await Promise.all([
      db
        .select({
          id: users.id,
          name: users.name,
          employeeCode: users.employeeCode,
          branchId: users.branchId,
          managerId: users.managerId,
          orgId: users.orgId,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1),
      orgId
        ? db
            .select({ date: publicHolidays.date, branchId: publicHolidays.branchId })
            .from(publicHolidays)
            .where(eq(publicHolidays.orgId, orgId))
        : Promise.resolve([]),
      orgId
        ? db.select().from(leavePolicies).where(eq(leavePolicies.orgId, orgId))
        : Promise.resolve([]),
    ]);
    if (!user) {
      return reply.status(404).send({ message: "User not found" });
    }

    // Filter statutory public holidays for organization (country/org-wide OR user's branch)
    const holidays = orgHolidays.filter(
      (h) => h.branchId === null || (user.branchId !== null && h.branchId === user.branchId),
    );
    const holidaySet = new Set(holidays.map((h) => h.date));

    // Calculate actual deductible working days
    let daysCount = body.isHalfDay
      ? 0.5
      : calculateWorkingDays(body.startDate, body.endDate, holidaySet);

    if (daysCount <= 0) {
      daysCount = body.isHalfDay ? 0.5 : 1.0; // minimum 1 day or half day
    }

    // Enforce organization leave policy rules (half-day & medical certificate threshold)
    if (orgId) {
      const matched = policyMatch.find(
        (p) =>
          canonicalTypes[p.leaveType.toLowerCase()] === canonicalType
      );
      if (matched) {
        if (body.isHalfDay && !matched.allowHalfDay) {
          return reply.status(400).send({
            message: `Half-day requests are not allowed for ${body.leaveType} leave.`,
          });
        }
        const isMedical = normalizedType === "sick" || normalizedType === "medical";
        if (isMedical && daysCount > matched.medicalCertThresholdDays && !body.attachmentUrl) {
          return reply.status(400).send({
            message: `A medical certificate attachment is required for medical leave exceeding ${matched.medicalCertThresholdDays} days.`,
          });
        }
      }
    }

    const code = `LR-${Date.now().toString().slice(-6)}`;

    // Check date overlaps and reserve available balance before creating the request, all in one transaction.
    const normalizeHalfDayPeriod = (period: string | null | undefined) => {
      const p = period?.trim().toLowerCase();
      if (p === "am" || p === "morning" || p === "first_half") return "am";
      if (p === "pm" || p === "afternoon" || p === "second_half") return "pm";
      return p || null;
    };

    const result = await db.transaction(async (tx) => {
      const overlappingCandidates = await tx
        .select({
          id: leaveRequests.id,
          code: leaveRequests.code,
          leaveType: leaveRequests.leaveType,
          startDate: leaveRequests.startDate,
          endDate: leaveRequests.endDate,
          isHalfDay: leaveRequests.isHalfDay,
          halfDayPeriod: leaveRequests.halfDayPeriod,
        })
        .from(leaveRequests)
        .where(
          and(
            eq(leaveRequests.userId, userId),
            notInArray(leaveRequests.status, ["draft", "rejected", "cancelled"]),
            lte(leaveRequests.startDate, body.endDate),
            gte(leaveRequests.endDate, body.startDate)
          )
        );

      const newPeriod = normalizeHalfDayPeriod(body.halfDayPeriod);
      const overlap = overlappingCandidates.find((r) => {
        const isSameSingleDay =
          r.startDate === r.endDate &&
          body.startDate === body.endDate &&
          r.startDate === body.startDate;
        const existingPeriod = normalizeHalfDayPeriod(r.halfDayPeriod);
        if (
          isSameSingleDay &&
          r.leaveType !== canonicalType &&
          r.isHalfDay &&
          body.isHalfDay &&
          existingPeriod &&
          newPeriod &&
          existingPeriod !== newPeriod
        ) {
          return false;
        }
        return true;
      });

      if (overlap) {
        return {
          ok: false as const,
          status: 409 as const,
          error: `Dates overlap with existing leave request ${overlap.code} (${overlap.startDate} to ${overlap.endDate}).`,
        };
      }

      const [balance] = await tx.select({ id: leaveBalances.id }).from(leaveBalances).where(
        and(eq(leaveBalances.userId, userId),
          inArray(sql<string>`lower(${leaveBalances.leaveType})`,
            canonicalType === "Annual" ? ["annual", "earned"] :
            canonicalType === "Sick" ? ["sick", "medical"] : [canonicalType.toLowerCase()]),
          eq(leaveBalances.year, new Date().getFullYear()))
      ).limit(1);
      if (!balance) return { ok: false as const, status: 400 as const, error: `No ${canonicalType} leave balance is configured` };
      const [reserved] = await tx.update(leaveBalances)
        .set({ pendingDays: sql`${leaveBalances.pendingDays} + ${daysCount}`, updatedAt: new Date() })
        .where(and(eq(leaveBalances.id, balance.id),
          sql`${leaveBalances.allocatedDays} + ${leaveBalances.carriedOverDays} - ${leaveBalances.usedDays} - ${leaveBalances.pendingDays} >= ${daysCount}`))
        .returning({ id: leaveBalances.id });
      if (!reserved) return { ok: false as const, status: 400 as const, error: `Insufficient ${canonicalType} leave balance` };

      // 1. Insert leave request with N+1 line manager auto-assigned as approver
      const [newRequest] = await tx
        .insert(leaveRequests)
        .values({
          orgId: orgId || null,
          code,
          userId,
          leaveType: canonicalType,
          startDate: body.startDate,
          endDate: body.endDate,
          isHalfDay: body.isHalfDay,
          halfDayPeriod: body.halfDayPeriod || null,
          daysCount: daysCount.toFixed(2),
          reason: body.reason,
          status: "pending_manager",
          approverId: user.managerId || null, // Waterfall N+1 Line Manager
          attachmentUrl: body.attachmentUrl || null,
        })
        .returning();

      // 2. Log to audit trail
      await tx.insert(leaveAuditLogs).values({
        orgId: orgId || null,
        requestId: newRequest.id,
        actorId: userId,
        action: "SUBMIT",
        fromStatus: null,
        toStatus: "pending_manager",
        comment: body.reason,
      });

      return { ok: true as const, created: newRequest };
    });
    if (!result.ok) return reply.status(result.status).send({ message: result.error });
    const created = result.created;

    // Invalidate leave balances cache in Redis
    await cacheService.del(`omni:leaves:balances:${userId}`);

    // If approver assigned, enqueue official push notification to manager
    if (created.approverId && orgId) {
      await queueService.enqueue({
        orgId,
        recipientUserIds: [created.approverId],
        title: "📝 Leave Request Submitted",
        body: `${user.name} submitted a ${created.leaveType} leave request (${created.startDate} to ${created.endDate}).`,
        category: "approvals",
        data: { actionRoute: "/leaves", requestId: created.id },
        persist: false, // Ephemeral push alert only; actionable request lives in approvals
      });
    }

    return reply.status(201).send({
      id: created.id,
      code: created.code,
      version: created.version,
      employeeId: user.id,
      employeeName: user.name,
      employeeCode: user.employeeCode,
      leaveType: created.leaveType,
      startDate: created.startDate,
      endDate: created.endDate,
      daysCount: parseFloat(created.daysCount),
      isHalfDay: created.isHalfDay,
      halfDayPeriod: created.halfDayPeriod || undefined,
      reason: created.reason,
      status: "Pending",
      approverId: created.approverId,
      appliedOn: created.appliedOn.toISOString().split("T")[0],
    });
  });

  // 5. Review Leave Request (Line Manager OR Option C HR Emergency Override)
  app.put<{
    Params: { id: string };
    Body: {
      action: "Approve" | "Reject";
      comment?: string;
      version?: number;
    };
  }>("/:id/review", async (request, reply) => {
    const { id } = request.params;
    const { action, comment, version } = request.body || {};
    const { userId, role, orgId, name: actorName } = request.user;

    const [req] = await db
      .select()
      .from(leaveRequests)
      .where(eq(leaveRequests.id, id))
      .limit(1);

    if (!req) {
      return reply.status(404).send({ message: "Leave request not found" });
    }

    // Already processed check (Conflict)
    if (req.status !== "pending_manager") {
      return reply.status(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Leave request has already been processed and cannot be reviewed again.",
      });
    }

    // Strict Anti-Self-Approval Enforcement (403 Forbidden)
    if (req.userId === userId) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: "Self-approval is strictly prohibited: you cannot review or approve your own leave request.",
      });
    }

    const isDirectManager = req.approverId === userId;
    const effective = await getUserEffectivePermissions(userId);
    const isHrOrAdmin = hasAnyEffectivePermission(effective, ["leaves:override"]);

    // Permission Enforcement: Must be either direct line manager or HR Admin (Option C)
    if (!isDirectManager && !isHrOrAdmin) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: "You are not authorized to approve this leave request. Only the assigned line manager or HR Admin can review.",
      });
    }

    // Optimistic Concurrency Control (OCC) Check
    if (typeof version === "number" && req.version !== version) {
      return reply.status(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Data has been modified by another user. Please refresh the page to load the latest changes.",
        currentVersion: req.version,
      });
    }

    const isOverride = !isDirectManager && isHrOrAdmin;
    const nextStatus = action === "Approve" ? "approved" : "rejected";
    const auditAction = isOverride
      ? action === "Approve"
        ? "HR_OVERRIDE_APPROVE"
        : "HR_OVERRIDE_REJECT"
      : action === "Approve"
      ? "APPROVE"
      : "REJECT";

    const updateCondition =
      typeof version === "number"
        ? and(eq(leaveRequests.id, id), eq(leaveRequests.version, version))
        : eq(leaveRequests.id, id);

    const [updated] = await db
      .update(leaveRequests)
      .set({
        status: nextStatus,
        version: sql`${leaveRequests.version} + 1`,
        managerComment: comment || (action === "Approve" ? "Approved" : "Rejected"),
        hrOverrideById: isOverride ? userId : null,
        hrOverrideReason: isOverride
          ? comment || `Emergency override approval by HR Admin (${actorName})`
          : null,
        updatedAt: new Date(),
      })
      .where(updateCondition)
      .returning();

    if (!updated) {
      const [currentReq] = await db
        .select()
        .from(leaveRequests)
        .where(eq(leaveRequests.id, id))
        .limit(1);

      if (currentReq) {
        return reply.status(409).send({
          statusCode: 409,
          error: "Conflict",
          message: "Data has been modified by another user. Please refresh the page to load the latest changes.",
          currentVersion: currentReq.version,
        });
      }
      return reply.status(404).send({ message: "Leave request not found" });
    }

    // Update leave balances: deduct pendingDays; increment usedDays if approved
    const days = parseFloat(req.daysCount);
    const canonKey = canonicalLeaveTypeKey(req.leaveType);
    const candidateTypes =
      canonKey === "annual"
        ? ["annual", "earned"]
        : canonKey === "medical"
          ? ["sick", "medical"]
          : canonKey === "exam"
            ? ["study", "exam"]
            : [canonKey];
    const [balance] = await db
      .select()
      .from(leaveBalances)
      .where(
        and(
          eq(leaveBalances.userId, req.userId),
          inArray(sql<string>`lower(${leaveBalances.leaveType})`, candidateTypes),
          eq(leaveBalances.year, new Date().getFullYear())
        )
      )
      .limit(1);

    if (balance) {
      const curPending = parseFloat(balance.pendingDays);
      const curUsed = parseFloat(balance.usedDays);
      const newPending = Math.max(0, curPending - days).toFixed(2);
      const newUsed = (action === "Approve" ? curUsed + days : curUsed).toFixed(2);

      await db
        .update(leaveBalances)
        .set({
          pendingDays: newPending,
          usedDays: newUsed,
          updatedAt: new Date(),
        })
        .where(eq(leaveBalances.id, balance.id));
    }

    // Log to immutable leave audit trail
    await db.insert(leaveAuditLogs).values({
      orgId: orgId || null,
      requestId: updated.id,
      actorId: userId,
      action: auditAction,
      fromStatus: req.status,
      toStatus: nextStatus,
      comment:
        comment ||
        (isOverride
          ? `Emergency HR override by ${actorName}`
          : `${action} by line manager ${actorName}`),
    });

    const [user] = await db.select().from(users).where(eq(users.id, updated.userId)).limit(1);

    // Invalidate leave balances cache in Redis for the target employee
    await cacheService.del(`omni:leaves:balances:${updated.userId}`);

    // Enqueue official push notification to the requesting employee
    if (orgId && updated.userId) {
      await queueService.enqueue({
        orgId,
        recipientUserIds: [updated.userId],
        title: action === "Approve" ? "✅ Leave Request Approved" : "❌ Leave Request Rejected",
        body: `Your ${updated.leaveType} leave request (${req.startDate} to ${req.endDate}) has been ${action === "Approve" ? "approved" : "rejected"}.`,
        category: "approvals",
        data: { actionRoute: "/leaves", requestId: updated.id },
        persist: true, // Official record saved to inbox
      });
    }

    return reply.send({
      id: updated.id,
      code: updated.code,
      version: updated.version,
      employeeId: user?.id,
      employeeName: user?.name,
      leaveType: updated.leaveType,
      daysCount: parseFloat(updated.daysCount),
      status: action === "Approve" ? "Approved" : "Rejected",
      managerComment: updated.managerComment,
      isEmergencyOverride: isOverride,
      hrOverrideReason: updated.hrOverrideReason,
      reviewedBy: actorName,
    });
  });

  // 6. GET /api/leaves/audit-logs (backward-compatible alias to GET /api/audit-logs)
  app.get<{ Querystring: { limit?: number; search?: string } }>(
    "/audit-logs",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission([], ["audit:view"]),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const payload = await fetchUnifiedTenantAuditLogs(orgId, request.query);
      return reply.send(payload);
    }
  );

  // 7. Leave Policies (GET & PUT)
  app.get("/policies", async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    let policies = await db
      .select()
      .from(leavePolicies)
      .where(eq(leavePolicies.orgId, orgId));

    if (policies.length === 0) {
      const defaults = [
        { orgId, leaveType: "Casual", annualEntitlement: "6.00", allowHalfDay: true, medicalCertThresholdDays: 2 },
        { orgId, leaveType: "Annual", annualEntitlement: "10.00", allowHalfDay: true, medicalCertThresholdDays: 2 },
        { orgId, leaveType: "Sick", annualEntitlement: "30.00", allowHalfDay: true, medicalCertThresholdDays: 2 },
        { orgId, leaveType: "Unpaid", annualEntitlement: "30.00", allowHalfDay: true, medicalCertThresholdDays: 2 },
      ];
      policies = await db.insert(leavePolicies).values(defaults).returning();
    }

    return reply.send({
      policies: policies.map((p) => ({
        id: p.id,
        leaveType: p.leaveType,
        annualEntitlement: parseFloat(p.annualEntitlement),
        allowHalfDay: p.allowHalfDay,
        medicalCertThresholdDays: p.medicalCertThresholdDays,
        isActive: p.isActive,
      })),
    });
  });

  app.put<{
    Body: {
      policies: Array<{
        leaveType: string;
        annualEntitlement: number;
        allowHalfDay: boolean;
        medicalCertThresholdDays: number;
        isActive?: boolean;
      }>;
    };
  }>(
    "/policies",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["leaves:override", "employees:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const items = request.body?.policies;
      if (!Array.isArray(items) || items.length === 0) {
        return reply.status(400).send({ message: "policies array is required" });
      }

      const values = items.map((item) => ({
        orgId,
        leaveType: item.leaveType,
        annualEntitlement: Number(item.annualEntitlement || 0).toFixed(2),
        allowHalfDay: Boolean(item.allowHalfDay),
        medicalCertThresholdDays: Math.max(0, Number(item.medicalCertThresholdDays) || 0),
        isActive: item.isActive ?? true,
        updatedAt: new Date(),
      }));

      const updated = await db
        .insert(leavePolicies)
        .values(values)
        .onConflictDoUpdate({
          target: [leavePolicies.orgId, leavePolicies.leaveType],
          set: {
            annualEntitlement: sql`excluded.annual_entitlement`,
            allowHalfDay: sql`excluded.allow_half_day`,
            medicalCertThresholdDays: sql`excluded.medical_cert_threshold_days`,
            isActive: sql`excluded.is_active`,
            updatedAt: sql`excluded.updated_at`,
          },
        })
        .returning();

      return reply.send({
        message: "Leave policies updated",
        policies: updated.map((p) => ({
          id: p.id,
          leaveType: p.leaveType,
          annualEntitlement: parseFloat(p.annualEntitlement),
          allowHalfDay: p.allowHalfDay,
          medicalCertThresholdDays: p.medicalCertThresholdDays,
          isActive: p.isActive,
        })),
      });
    }
  );

  // 8. Public Holidays CRUD (Country / Branch-Scoped)
  app.get<{ Querystring: { year?: number; branchId?: string } }>(
    "/holidays",
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { year, branchId } = request.query || {};
      const conditions = [eq(publicHolidays.orgId, orgId)];
      if (year) conditions.push(eq(publicHolidays.year, Number(year)));
      if (branchId) {
        conditions.push(or(isNull(publicHolidays.branchId), eq(publicHolidays.branchId, branchId))!);
      }

      const rows = await db
        .select({
          id: publicHolidays.id,
          name: publicHolidays.name,
          date: publicHolidays.date,
          year: publicHolidays.year,
          branchId: publicHolidays.branchId,
          branchName: officeLocations.name,
          isSubstitute: publicHolidays.isSubstitute,
        })
        .from(publicHolidays)
        .leftJoin(officeLocations, eq(publicHolidays.branchId, officeLocations.id))
        .where(and(...conditions))
        .orderBy(publicHolidays.date);

      return reply.send({ holidays: rows });
    }
  );

  app.post<{
    Body: { name: string; date: string; branchId?: string | null; isSubstitute?: boolean };
  }>(
    "/holidays",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["leaves:override", "employees:manage", "shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { name, date, branchId, isSubstitute = false } = request.body || {};
      if (!name?.trim() || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
        return reply.status(400).send({ message: "Valid holiday name and YYYY-MM-DD date are required" });
      }
      const trimmedDate = date.trim();
      const year = Number(trimmedDate.slice(0, 4));

      let resolvedBranchId: string | null = null;
      let branchName: string | null = null;
      if (branchId && branchId.trim()) {
        const [branchRow] = await db
          .select({ id: officeLocations.id, name: officeLocations.name })
          .from(officeLocations)
          .where(and(eq(officeLocations.id, branchId.trim()), eq(officeLocations.orgId, orgId)))
          .limit(1);
        if (!branchRow) {
          return reply.status(400).send({ message: "Selected branch does not belong to your organization" });
        }
        resolvedBranchId = branchRow.id;
        branchName = branchRow.name;
      }

      const [created] = await db
        .insert(publicHolidays)
        .values({
          orgId,
          branchId: resolvedBranchId,
          name: name.trim(),
          date: trimmedDate,
          year,
          isSubstitute: Boolean(isSubstitute),
        })
        .returning();

      return reply.status(201).send({
        id: created.id,
        name: created.name,
        date: created.date,
        year: created.year,
        branchId: created.branchId,
        branchName,
        isSubstitute: created.isSubstitute,
      });
    }
  );

  app.put<{
    Params: { id: string };
    Body: { name: string; date: string; branchId?: string | null; isSubstitute?: boolean };
  }>(
    "/holidays/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["leaves:override", "employees:manage", "shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { id } = request.params;
      const { name, date, branchId, isSubstitute = false } = request.body || {};
      if (!name?.trim() || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
        return reply.status(400).send({ message: "Valid holiday name and YYYY-MM-DD date are required" });
      }
      const trimmedDate = date.trim();
      const year = Number(trimmedDate.slice(0, 4));

      let resolvedBranchId: string | null = null;
      let branchName: string | null = null;
      if (branchId && branchId.trim()) {
        const [branchRow] = await db
          .select({ id: officeLocations.id, name: officeLocations.name })
          .from(officeLocations)
          .where(and(eq(officeLocations.id, branchId.trim()), eq(officeLocations.orgId, orgId)))
          .limit(1);
        if (!branchRow) {
          return reply.status(400).send({ message: "Selected branch does not belong to your organization" });
        }
        resolvedBranchId = branchRow.id;
        branchName = branchRow.name;
      }

      const [updated] = await db
        .update(publicHolidays)
        .set({
          branchId: resolvedBranchId,
          name: name.trim(),
          date: trimmedDate,
          year,
          isSubstitute: Boolean(isSubstitute),
        })
        .where(and(eq(publicHolidays.id, id), eq(publicHolidays.orgId, orgId)))
        .returning();

      if (!updated) {
        return reply.status(404).send({ message: "Holiday not found" });
      }

      return reply.send({
        id: updated.id,
        name: updated.name,
        date: updated.date,
        year: updated.year,
        branchId: updated.branchId,
        branchName,
        isSubstitute: updated.isSubstitute,
      });
    }
  );

  app.delete<{ Params: { id: string } }>(
    "/holidays/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["leaves:override", "employees:manage", "shifts:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      const { id } = request.params;
      const [deleted] = await db
        .delete(publicHolidays)
        .where(and(eq(publicHolidays.id, id), orgId ? eq(publicHolidays.orgId, orgId) : undefined))
        .returning();

      if (!deleted) {
        return reply.status(404).send({ message: "Holiday not found" });
      }
      return reply.send({ message: "Holiday removed", id: deleted.id });
    }
  );
};
