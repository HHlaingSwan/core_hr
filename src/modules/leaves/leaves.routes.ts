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
        user: users,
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

  // 3. Get pending approvals (Waterfall: Line Manager views subordinates, HR/Admin views all for Option C override)
  app.get("/pending-approvals", async (request, reply) => {
    const { userId, orgId } = request.user;

    const effective = await getUserEffectivePermissions(userId);
    const isHrOrAdmin = hasAnyEffectivePermission(effective, ["leaves:override"]);

    // Waterfall filter:
    // 1. Never show own requests in pending approval queue (cannot self-approve)
    // 2. If HR/Admin, see all pending within organization
    // 3. If Line Manager, see only direct subordinates where approverId == userId
    const conditions = [
      eq(leaveRequests.status, "pending_manager"),
      ne(leaveRequests.userId, userId),
    ];
    if (orgId) {
      conditions.push(eq(leaveRequests.orgId, orgId));
    }
    if (!isHrOrAdmin) {
      conditions.push(eq(leaveRequests.approverId, userId));
    }

    const requests = await db
      .select({
        req: leaveRequests,
        user: users,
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
    const balanceMap = new Map(
      balances.map((b) => [
        `${b.userId}:${b.leaveType.toLowerCase()}`,
        Math.max(
          0,
          parseFloat(b.allocatedDays) +
            parseFloat(b.carriedOverDays) -
            parseFloat(b.usedDays) -
            parseFloat(b.pendingDays)
        ),
      ])
    );

    const mapped = requests.map(({ req, user }) => ({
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
      remainingBalance: balanceMap.get(`${user.id}:${req.leaveType.toLowerCase()}`) ?? null,
      isHalfDay: req.isHalfDay,
      halfDayPeriod: req.halfDayPeriod || undefined,
      reason: req.reason,
      status: "Pending",
      appliedOn: req.appliedOn.toISOString().split("T")[0],
      approverId: req.approverId,
      canDirectApprove: req.approverId === userId,
      isEmergencyOverride: isHrOrAdmin && req.approverId !== userId,
    }));

    return reply.send(mapped);
  });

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

    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) {
      return reply.status(404).send({ message: "User not found" });
    }

    // Load statutory public holidays for organization (country/org-wide OR user's branch)
    const holidays = orgId
      ? await db
          .select({ date: publicHolidays.date })
          .from(publicHolidays)
          .where(
            and(
              eq(publicHolidays.orgId, orgId),
              user.branchId
                ? or(isNull(publicHolidays.branchId), eq(publicHolidays.branchId, user.branchId))
                : isNull(publicHolidays.branchId)
            )
          )
      : [];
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
      const policyMatch = await db
        .select()
        .from(leavePolicies)
        .where(eq(leavePolicies.orgId, orgId));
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
    const [balance] = await db
      .select()
      .from(leaveBalances)
      .where(
        and(
          eq(leaveBalances.userId, req.userId),
          eq(leaveBalances.leaveType, req.leaveType),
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

  // 6. GET /api/audit-logs (tenant immutable audit logs for Admin and Line Managers)
  app.get(
    "/audit-logs",
    {
      preHandler: [
        authenticate,
        authorizeRoleOrPermission(
          ["admin", "manager", "hr", "c_level"],
          ["audit:view", "leaves:approve", "leaves:override"]
        ),
      ],
    },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }

      const [leaveLogs, attLogs] = await Promise.all([
        db
          .select({
            id: leaveAuditLogs.id,
            requestId: leaveAuditLogs.requestId,
            requestCode: leaveRequests.code,
            actorId: leaveAuditLogs.actorId,
            actorName: users.name,
            actorRole: users.role,
            action: leaveAuditLogs.action,
            fromStatus: leaveAuditLogs.fromStatus,
            toStatus: leaveAuditLogs.toStatus,
            comment: leaveAuditLogs.comment,
            createdAt: leaveAuditLogs.createdAt,
          })
          .from(leaveAuditLogs)
          .leftJoin(users, eq(leaveAuditLogs.actorId, users.id))
          .leftJoin(leaveRequests, eq(leaveAuditLogs.requestId, leaveRequests.id))
          .where(eq(leaveAuditLogs.orgId, orgId))
          .orderBy(desc(leaveAuditLogs.createdAt))
          .limit(80),
        db
          .select({
            id: attendanceAuditLogs.id,
            actorId: attendanceAuditLogs.actorId,
            actorName: users.name,
            actorRole: users.role,
            action: attendanceAuditLogs.action,
            severity: attendanceAuditLogs.severity,
            comment: attendanceAuditLogs.comment,
            metadata: attendanceAuditLogs.metadata,
            createdAt: attendanceAuditLogs.createdAt,
          })
          .from(attendanceAuditLogs)
          .leftJoin(users, eq(attendanceAuditLogs.actorId, users.id))
          .where(eq(attendanceAuditLogs.orgId, orgId))
          .orderBy(desc(attendanceAuditLogs.createdAt))
          .limit(80),
      ]);

      const merged = [
        ...leaveLogs.map((l) => ({
          id: l.id,
          requestId: l.requestId,
          requestCode: l.requestCode,
          actorId: l.actorId,
          actorName: l.actorName || "System Actor",
          actorRole: l.actorRole || "Admin",
          action: l.action,
          severity: "info" as const,
          fromStatus: l.fromStatus,
          toStatus: l.toStatus,
          comment: l.comment,
          timestamp: l.createdAt.toISOString(),
        })),
        ...attLogs.map((a) => ({
          id: a.id,
          requestId: null,
          requestCode: a.action,
          actorId: a.actorId,
          actorName: a.actorName || "Employee",
          actorRole: a.actorRole || "staff",
          action: a.action,
          severity: a.severity,
          fromStatus: null,
          toStatus: a.action === "MOCK_GPS_BLOCKED" ? "BLOCKED" : null,
          comment: a.comment,
          timestamp: a.createdAt.toISOString(),
        })),
      ].sort((a, b) => b.timestamp.localeCompare(a.timestamp));

      return reply.send({
        count: merged.length,
        auditLogs: merged.slice(0, 100),
      });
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

      const updated = await db.transaction(async (tx) => {
        const results = [];
        for (const item of items) {
          const [existing] = await tx
            .select()
            .from(leavePolicies)
            .where(and(eq(leavePolicies.orgId, orgId), eq(leavePolicies.leaveType, item.leaveType)))
            .limit(1);

          if (existing) {
            const [row] = await tx
              .update(leavePolicies)
              .set({
                annualEntitlement: Number(item.annualEntitlement || 0).toFixed(2),
                allowHalfDay: Boolean(item.allowHalfDay),
                medicalCertThresholdDays: Math.max(0, Number(item.medicalCertThresholdDays) || 0),
                isActive: item.isActive ?? true,
                updatedAt: new Date(),
              })
              .where(eq(leavePolicies.id, existing.id))
              .returning();
            results.push(row);
          } else {
            const [row] = await tx
              .insert(leavePolicies)
              .values({
                orgId,
                leaveType: item.leaveType,
                annualEntitlement: Number(item.annualEntitlement || 0).toFixed(2),
                allowHalfDay: Boolean(item.allowHalfDay),
                medicalCertThresholdDays: Math.max(0, Number(item.medicalCertThresholdDays) || 0),
                isActive: item.isActive ?? true,
              })
              .returning();
            results.push(row);
          }
        }
        return results;
      });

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
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["leaves:override", "employees:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      if (!orgId) {
        return reply.status(400).send({ message: "Organization ID is required" });
      }
      const { name, date, branchId, isSubstitute = false } = request.body || {};
      if (!name?.trim() || !date) {
        return reply.status(400).send({ message: "name and date are required" });
      }
      const year = new Date(date).getFullYear();

      const [created] = await db
        .insert(publicHolidays)
        .values({
          orgId,
          branchId: branchId || null,
          name: name.trim(),
          date,
          year,
          isSubstitute,
        })
        .returning();

      return reply.status(201).send(created);
    }
  );

  app.delete<{ Params: { id: string } }>(
    "/holidays/:id",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "c_level"], ["leaves:override", "employees:manage"])] },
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
