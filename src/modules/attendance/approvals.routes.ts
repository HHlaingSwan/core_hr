import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq, and, desc, inArray } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  attendanceRecords,
  attendanceRegularizations,
  attendanceAuditLogs,
} from "../../db/schema/attendance.js";
import { users } from "../../db/schema/users.js";
import {
  authorizeRoleOrPermission,
  getUserEffectivePermissions,
  hasAnyEffectivePermission,
} from "../../middleware/auth.js";
import { queueService } from "../../services/queue.service.js";
import { formatTimeString } from "./attendance.helpers.js";

export const approvalsRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // 5. Submit Attendance Regularization Request
  app.post("/regularize", async (request, reply) => {
    const userId = request.user.userId;
    const orgId = request.user.orgId;
    const body = request.body as {
      date: string;
      requestedClockIn?: string;
      requestedClockOut?: string;
      reason: string;
    };

    if (!body || !body.date || !body.reason) {
      return reply.status(400).send({
        statusCode: 400,
        message: "Date and reason are required fields for regularization.",
      });
    }

    // Check if user already has a pending regularization for this exact date
    const [existingPending] = await db
      .select()
      .from(attendanceRegularizations)
      .where(
        and(
          eq(attendanceRegularizations.userId, userId),
          eq(attendanceRegularizations.date, body.date),
          eq(attendanceRegularizations.status, "pending"),
        ),
      )
      .limit(1);

    if (existingPending) {
      return reply.status(409).send({
        statusCode: 409,
        message:
          "A pending regularization request already exists for this date.",
      });
    }

    // Check if an existing attendanceRecord exists for this date
    const [existingRecord] = await db
      .select()
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.userId, userId),
          eq(attendanceRecords.date, body.date),
        ),
      )
      .limit(1);

    const [created] = await db
      .insert(attendanceRegularizations)
      .values({
        orgId: orgId || null,
        userId,
        attendanceRecordId: existingRecord?.id || null,
        date: body.date,
        requestedClockIn: body.requestedClockIn || null,
        requestedClockOut: body.requestedClockOut || null,
        reason: body.reason,
        status: "pending",
      })
      .returning();

    return reply.status(201).send(created);
  });

  // 6. Get My Regularization Requests
  app.get("/regularize/my-requests", async (request, reply) => {
    const userId = request.user.userId;

    const requests = await db
      .select()
      .from(attendanceRegularizations)
      .where(eq(attendanceRegularizations.userId, userId))
      .orderBy(desc(attendanceRegularizations.createdAt));

    return reply.send(requests);
  });

  // 7. Get Pending Regularization Requests (Manager/HR/Admin)
  app.get(
    "/regularize/pending",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "c_level"], ["attendance:approve", "attendance:manage"])] },
    async (request, reply) => {
      const orgId = request.user.orgId;
      const hasOrgScope = hasAnyEffectivePermission(await getUserEffectivePermissions(request.user.userId), ["employees:view_all", "employees:manage", "attendance:manage"]);
      const callerId = request.user.userId;

      const query = db
        .select({
          id: attendanceRegularizations.id,
          orgId: attendanceRegularizations.orgId,
          userId: attendanceRegularizations.userId,
          attendanceRecordId: attendanceRegularizations.attendanceRecordId,
          date: attendanceRegularizations.date,
          requestedClockIn: attendanceRegularizations.requestedClockIn,
          requestedClockOut: attendanceRegularizations.requestedClockOut,
          reason: attendanceRegularizations.reason,
          status: attendanceRegularizations.status,
          createdAt: attendanceRegularizations.createdAt,
          employeeName: users.name,
          employeeCode: users.employeeCode,
          departmentName: users.departmentName,
          managerId: users.managerId,
        })
        .from(attendanceRegularizations)
        .innerJoin(users, eq(attendanceRegularizations.userId, users.id))
        .where(
          and(
            orgId ? eq(attendanceRegularizations.orgId, orgId) : undefined,
            eq(attendanceRegularizations.status, "pending"),
            !hasOrgScope
              ? eq(users.managerId, callerId)
              : undefined,
          ),
        )
        .orderBy(desc(attendanceRegularizations.createdAt));

      const pending = await query;
      return reply.send(pending);
    },
  );

  // 8. Review Regularization Request (Atomic Multi-Table Mutation)
  app.put(
    "/regularize/:id/review",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "c_level"], ["attendance:approve"])] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { status, comment } = request.body as {
        status: "approved" | "rejected";
        comment?: string;
      };
      const approverId = request.user.userId;
      const hasOrgScope = hasAnyEffectivePermission(await getUserEffectivePermissions(request.user.userId), ["employees:view_all", "employees:manage", "attendance:manage"]);
      const orgId = request.user.orgId;

      if (!status || !["approved", "rejected"].includes(status)) {
        return reply.status(400).send({
          statusCode: 400,
          message:
            "Invalid review decision. Status must be 'approved' or 'rejected'.",
        });
      }

      // Execute within an atomic SQL transaction
      const result = await db.transaction(async (tx) => {
        // Fetch request with requesting employee info for IDOR / authorization check
        const [reg] = await tx
          .select({
            request: attendanceRegularizations,
            employeeManagerId: users.managerId,
          })
          .from(attendanceRegularizations)
          .innerJoin(users, eq(attendanceRegularizations.userId, users.id))
          .where(
            and(
              eq(attendanceRegularizations.id, id),
              orgId ? eq(attendanceRegularizations.orgId, orgId) : undefined,
            ),
          )
          .limit(1);

        if (!reg) {
          throw {
            statusCode: 404,
            message: "Attendance regularization request not found.",
          };
        }

        if (reg.request.status !== "pending") {
          throw {
            statusCode: 400,
            message: `This request has already been ${reg.request.status}.`,
          };
        }

        // Object-level authorization check: manager can only review their direct reports
        if (
          !hasOrgScope &&
          reg.employeeManagerId !== approverId
        ) {
          throw {
            statusCode: 403,
            message:
              "You can only approve or reject regularizations for your direct team members.",
          };
        }

        // Update the regularization row
        const [updatedReg] = await tx
          .update(attendanceRegularizations)
          .set({
            status,
            approverId,
            approverComment: comment || null,
            reviewedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(attendanceRegularizations.id, id))
          .returning();

        // If approved, update or create attendance_records
        if (status === "approved") {
          const reqItem = reg.request;
          const [existingRecord] = await tx
            .select()
            .from(attendanceRecords)
            .where(
              and(
                eq(attendanceRecords.userId, reqItem.userId),
                eq(attendanceRecords.date, reqItem.date),
              ),
            )
            .limit(1);

          const finalIn =
            reqItem.requestedClockIn ||
            existingRecord?.clockInTime ||
            "09:00:00";
          const finalOut =
            reqItem.requestedClockOut ||
            existingRecord?.clockOutTime ||
            "17:00:00";

          let workMinutes = 480;
          if (finalIn && finalOut) {
            const [inH, inM] = finalIn.split(":").map(Number);
            const [outH, outM] = finalOut.split(":").map(Number);
            workMinutes = Math.max(0, outH * 60 + outM - (inH * 60 + inM));
          }

          if (existingRecord) {
            await tx
              .update(attendanceRecords)
              .set({
                clockInTime: finalIn,
                clockOutTime: finalOut,
                workMinutes,
                status: "present",
                isRegularized: true,
                regularizedBy: approverId,
                regularizeReason: reqItem.reason,
                updatedAt: new Date(),
              })
              .where(eq(attendanceRecords.id, existingRecord.id));
          } else {
            await tx.insert(attendanceRecords).values({
              orgId: reqItem.orgId,
              userId: reqItem.userId,
              date: reqItem.date,
              clockInTime: finalIn,
              clockOutTime: finalOut,
              workMinutes,
              status: "present",
              isRegularized: true,
              regularizedBy: approverId,
              regularizeReason: reqItem.reason,
              source: "manual",
            });
          }
        }

        return updatedReg;
      });

      return reply.send({
        message: `Regularization request successfully ${status}.`,
        regularization: result,
      });
    },
  );

  // 10. Outsite Duty Pending Approvals (Line Manager / HR)
  app.get(
    "/outsite/pending",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "c_level"], ["attendance:approve"])] },
    async (request, reply) => {
      const callerId = request.user.userId;
      const hasOrgScope = hasAnyEffectivePermission(await getUserEffectivePermissions(callerId), ["employees:view_all", "employees:manage", "attendance:manage"]);
      const orgId = request.user.orgId;

      const rows = await db
        .select({
          id: attendanceRecords.id,
          userId: attendanceRecords.userId,
          employeeName: users.name,
          employeeCode: users.employeeCode,
          departmentName: users.departmentName,
          date: attendanceRecords.date,
          clockInTime: attendanceRecords.clockInTime,
          clockOutTime: attendanceRecords.clockOutTime,
          latitude: attendanceRecords.latitude,
          longitude: attendanceRecords.longitude,
          locationName: attendanceRecords.locationName,
          note: attendanceRecords.note,
          approvalStatus: attendanceRecords.approvalStatus,
        })
        .from(attendanceRecords)
        .innerJoin(users, eq(attendanceRecords.userId, users.id))
        .where(
          and(
            orgId ? eq(attendanceRecords.orgId, orgId) : undefined,
            eq(attendanceRecords.status, "remote"),
            eq(attendanceRecords.approvalStatus, "pending"),
            !hasOrgScope ? eq(users.managerId, callerId) : undefined,
          ),
        )
        .orderBy(desc(attendanceRecords.date));

      return reply.send(
        rows.map((r) => ({
          ...r,
          clockInTime: formatTimeString(r.clockInTime) || null,
          clockOutTime: formatTimeString(r.clockOutTime) || null,
        })),
      );
    },
  );

  // 11. Review Outsite Duty Request (Approve / Reject)
  app.put<{
    Params: { id: string };
    Body: { status: "approved" | "rejected"; comment?: string };
  }>(
    "/outsite/:id/review",
    { preHandler: [authorizeRoleOrPermission(["admin", "hr", "manager", "c_level"], ["attendance:approve"])] },
    async (request, reply) => {
      const { id } = request.params;
      const { status, comment } = request.body || {};
      const approverId = request.user.userId;
      
      const orgId = request.user.orgId;

      if (!status || !["approved", "rejected"].includes(status)) {
        return reply.status(400).send({ message: "Status must be 'approved' or 'rejected'" });
      }

      const [existing] = await db
        .select({
          record: attendanceRecords,
          managerId: users.managerId,
          employeeName: users.name,
        })
        .from(attendanceRecords)
        .innerJoin(users, eq(attendanceRecords.userId, users.id))
        .where(
          and(
            eq(attendanceRecords.id, id),
            orgId ? eq(attendanceRecords.orgId, orgId) : undefined,
          ),
        )
        .limit(1);

      if (!existing) {
        return reply.status(404).send({ message: "Outsite attendance record not found" });
      }

      const effective = await getUserEffectivePermissions(approverId);
      const hasOrgScope = hasAnyEffectivePermission(effective, [
        "employees:view_all",
        "employees:manage",
        "attendance:manage",
      ]);
      if (!hasOrgScope && existing.managerId !== approverId) {
        return reply.status(403).send({
          message: "You can only review outsite requests for your direct team members.",
        });
      }

      const updated = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(attendanceRecords)
          .set({
            approvalStatus: status,
            approvedBy: approverId,
            approvedAt: new Date(),
            approvalComment: comment?.trim() || null,
            updatedAt: new Date(),
          })
          .where(eq(attendanceRecords.id, id))
          .returning();

        await tx.insert(attendanceAuditLogs).values({
          orgId: orgId || null,
          actorId: approverId,
          targetUserId: existing.record.userId,
          action: status === "approved" ? "OUTSITE_APPROVED" : "OUTSITE_REJECTED",
          severity: status === "rejected" ? "warning" : "info",
          comment:
            comment?.trim() ||
            `Outsite duty on ${existing.record.date} for ${existing.employeeName} ${status}`,
        });

        return row;
      });

      if (orgId) {
        await queueService
          .enqueue({
            orgId,
            recipientUserIds: [existing.record.userId],
            title: `Outsite Duty ${status === "approved" ? "Approved" : "Rejected"}`,
            body:
              comment?.trim() ||
              `Your outsite duty on ${existing.record.date} has been ${status}.`,
            category: "approvals",
            data: { type: "outsite_review", recordId: id, status },
          })
          .catch(() => {});
      }

      return reply.send({
        message: `Outsite duty ${status}`,
        record: updated,
      });
    },
  );
};
