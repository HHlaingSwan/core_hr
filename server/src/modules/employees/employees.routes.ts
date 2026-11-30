import { FastifyInstance, FastifyPluginAsync } from "fastify";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { eq, and, ilike, or, sql } from "drizzle-orm";
import { db } from "../../db/index";
import { users, departments, refreshTokens } from "../../db/schema/users";
import { officeLocations } from "../../db/schema/attendance";
import { leaveBalances, leavePolicies } from "../../db/schema/leaves";
import {
  authenticate,
  authorizeRoleOrPermission,
  getUserEffectivePermissions,
  hasRoleOrPermission,
} from "../../middleware/auth";

export interface AllowanceBreakdown {
  transport?: number;
  meal?: number;
  other?: number;
}

function computeAllowancesTotal(
  breakdown?: AllowanceBreakdown | null,
  fallback?: string
): string {
  if (breakdown && typeof breakdown === "object") {
    const total =
      (Number(breakdown.transport) || 0) +
      (Number(breakdown.meal) || 0) +
      (Number(breakdown.other) || 0);
    return total.toFixed(2);
  }
  return fallback ?? "0.00";
}

function generateTempPassword(): string {
  const random = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `WorkHub@${random}!`;
}

function buildDefaultLeaveBalances(
  orgId: string,
  userId: string,
  year: number,
  policies?: Array<{ leaveType: string; annualEntitlement: string }>
) {
  const defaults = [
    { leaveType: "Annual", allocatedDays: "10.00" },
    { leaveType: "Sick", allocatedDays: "30.00" },
    { leaveType: "Casual", allocatedDays: "6.00" },
    { leaveType: "Unpaid", allocatedDays: "30.00" },
  ];
  const source =
    policies && policies.length > 0
      ? policies.map((p) => ({ leaveType: p.leaveType, allocatedDays: p.annualEntitlement }))
      : defaults;

  return source.map((item) => ({
    orgId,
    userId,
    leaveType: item.leaveType,
    year,
    allocatedDays: item.allocatedDays,
    usedDays: "0.00",
    pendingDays: "0.00",
    carriedOverDays: "0.00",
  }));
}

export const employeesRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // 1. Get Employees Directory (Scoped to user's Organization with Backward-Compatible Pagination)
  app.get<{
    Querystring: {
      departmentId?: string;
      branchId?: string;
      scope?: string;
      search?: string;
      role?: string;
      limit?: number;
      offset?: number;
    };
  }>("/", { preHandler: [authenticate] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "User is not associated with an organization" });
    }

    const { departmentId, branchId, scope, search, role } = request.query;
    const isDirectoryScope = scope === "directory";
    const limit = Math.min(Math.max(1, Number(request.query.limit) || 50), 100);
    const offset = Math.max(0, Number(request.query.offset) || 0);

    const conditions = [eq(users.orgId, orgId)];

    if (isDirectoryScope) {
      conditions.push(eq(users.active, true));
    } else {
      // If caller is a manager without org-wide employee management permissions, scope to direct reports
      const callerRole = request.user.role?.toLowerCase();
      const callerEffective = await getUserEffectivePermissions(request.user.userId);
      if (
        callerRole === "manager" &&
        !callerEffective.isOrgAdmin &&
        !callerEffective.permissions.includes("employees:manage")
      ) {
        conditions.push(eq(users.managerId, request.user.userId));
      }
    }

    if (departmentId) {
      conditions.push(eq(users.departmentId, departmentId));
    }
    if (branchId) {
      conditions.push(eq(users.branchId, branchId));
    }
    if (role) {
      conditions.push(eq(users.role, role.toLowerCase()));
    }
    if (search) {
      conditions.push(
        or(
          ilike(users.name, `%${search}%`),
          ilike(users.email, `%${search}%`),
          ilike(users.employeeCode, `%${search}%`),
          ilike(users.designation, `%${search}%`),
          ilike(users.departmentName, `%${search}%`)
        )!
      );
    }

    // High performance total count aggregation for accurate pagination metadata
    const [countResult] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(users)
      .where(and(...conditions));
    const totalCount = countResult?.total || 0;

    const employeeList = await db
      .select({
        id: users.id,
        employeeCode: users.employeeCode,
        name: users.name,
        email: users.email,
        phone: users.phone,
        avatarUrl: users.avatarUrl,
        role: users.role,
        roleId: users.roleId,
        permissions: users.permissions,
        departmentId: users.departmentId,
        departmentName: users.departmentName,
        branchId: users.branchId,
        branchName: officeLocations.name,
        designation: users.designation,
        managerId: users.managerId,
        managerName: users.managerName,
        employmentType: users.employmentType,
        employmentStatus: users.employmentStatus,
        startDate: users.startDate,
        probationEndDate: users.probationEndDate,
        dateOfBirth: users.dateOfBirth,
        gender: users.gender,
        maritalStatus: users.maritalStatus,
        personalEmail: users.personalEmail,
        currentAddress: users.currentAddress,
        emergencyContactName: users.emergencyContactName,
        emergencyContactRelationship: users.emergencyContactRelationship,
        emergencyContactPhone: users.emergencyContactPhone,
        nrcNumber: users.nrcNumber,
        ssbNumber: users.ssbNumber,
        bankName: users.bankName,
        bankAccountHolderName: users.bankAccountHolderName,
        bankAccountNumber: users.bankAccountNumber,
        baseSalary: users.baseSalary,
        allowances: users.allowances,
        allowanceBreakdown: users.allowanceBreakdown,
        active: users.active,
        version: users.version,
        createdAt: users.createdAt,
      })
      .from(users)
      .leftJoin(officeLocations, eq(users.branchId, officeLocations.id))
      .where(and(...conditions))
      .orderBy(users.employeeCode)
      .limit(limit)
      .offset(offset);

    // Salary & sensitive PII redaction
    const hasSalaryAccess = isDirectoryScope
      ? false
      : await hasRoleOrPermission(
          request.user.userId,
          ["admin", "hr", "payroll", "finance", "director", "c_level"],
          ["employees:salary:view"],
          { isJwtOrgAdmin: Boolean(request.user.isOrgAdmin) }
        );

    const sanitizedList = employeeList.map((emp) => {
      if (isDirectoryScope) {
        return {
          id: emp.id,
          employeeCode: emp.employeeCode,
          name: emp.name,
          email: emp.email,
          phone: emp.phone,
          avatarUrl: emp.avatarUrl,
          role: emp.role,
          departmentId: emp.departmentId,
          departmentName: emp.departmentName,
          branchId: emp.branchId,
          branchName: emp.branchName,
          designation: emp.designation,
          managerId: emp.managerId,
          managerName: emp.managerName,
          active: emp.active,
        };
      }
      if (!hasSalaryAccess) {
        const {
          baseSalary,
          allowances,
          allowanceBreakdown,
          bankName,
          bankAccountHolderName,
          bankAccountNumber,
          ...rest
        } = emp;
        return rest;
      }
      return emp;
    });

    return reply.send({
      count: totalCount,
      limit,
      offset,
      employees: sanitizedList,
    });
  });

  // 1b. Get Public Organization Chart Hierarchy (Authenticated, non-sensitive fields only)
  app.get("/org-chart", { preHandler: [authenticate] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "User is not associated with an organization" });
    }

    const members = await db
      .select({
        id: users.id,
        employeeCode: users.employeeCode,
        name: users.name,
        email: users.email,
        avatarUrl: users.avatarUrl,
        role: users.role,
        isOrgAdmin: users.isOrgAdmin,
        departmentId: users.departmentId,
        departmentName: users.departmentName,
        designation: users.designation,
        managerId: users.managerId,
        managerName: users.managerName,
        active: users.active,
      })
      .from(users)
      .where(and(eq(users.orgId, orgId), eq(users.active, true)))
      .orderBy(users.employeeCode);

    return reply.send({
      count: members.length,
      employees: members,
    });
  });

  // 2. Provision New Employee (HR & Admin Only - Web Only)
  app.post<{
    Body: {
      name: string;
      email: string;
      employeeCode: string;
      initialPassword: string;
      role?: string;
      roleId?: string;
      customPermissions?: string[];
      permissions?: string[];
      departmentId?: string;
      branchId?: string;
      designation?: string;
      managerId?: string;
      employmentType?: string;
      employmentStatus?: string;
      probationEndDate?: string;
      baseSalary?: string;
      allowances?: string;
      allowanceBreakdown?: AllowanceBreakdown;
      startDate?: string;
      dateOfBirth?: string;
      gender?: string;
      maritalStatus?: string;
      personalEmail?: string;
      currentAddress?: string;
      emergencyContactName?: string;
      emergencyContactRelationship?: string;
      emergencyContactPhone?: string;
      nrcNumber?: string;
      ssbNumber?: string;
      phone?: string;
      bankName?: string;
      bankAccountHolderName?: string;
      bankAccountNumber?: string;
    };
  }>("/", { preHandler: [authenticate, authorizeRoleOrPermission(["admin", "hr", "c_level"], ["employees:manage"])] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    const {
      name,
      email,
      employeeCode,
      initialPassword,
      role = "employee",
      roleId,
      customPermissions,
      permissions: reqPermissions,
      departmentId,
      branchId,
      designation,
      managerId,
      employmentType = "Full-time",
      employmentStatus = "active",
      probationEndDate,
      baseSalary = "0.00",
      allowances = "0.00",
      allowanceBreakdown,
      startDate,
      dateOfBirth,
      gender,
      maritalStatus,
      personalEmail,
      currentAddress,
      emergencyContactName,
      emergencyContactRelationship,
      emergencyContactPhone,
      nrcNumber,
      ssbNumber,
      phone,
      bankName,
      bankAccountHolderName,
      bankAccountNumber,
    } = request.body || {};

    if (!name || !email || !employeeCode || !initialPassword) {
      return reply.status(400).send({
        message: "name, email, employeeCode, and initialPassword are required",
      });
    }

    // Check unique email
    const [existing] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    if (existing) {
      return reply.status(409).send({ message: "An employee with this email already exists" });
    }

    // Resolve department name
    let resolvedDepartmentName: string | null = null;
    if (departmentId) {
      const [dept] = await db
        .select()
        .from(departments)
        .where(eq(departments.id, departmentId))
        .limit(1);
      if (dept) resolvedDepartmentName = dept.name;
    }

    // Resolve manager name
    let resolvedManagerName: string | null = null;
    if (managerId) {
      const [mgr] = await db
        .select()
        .from(users)
        .where(eq(users.id, managerId))
        .limit(1);
      if (mgr) resolvedManagerName = mgr.name;
    }

    // Hash initial password
    const passwordHash = await bcrypt.hash(initialPassword, 10);

    // Atomic employee creation & leave balance allocation via Drizzle Transaction
    const newEmployee = await db.transaction(async (tx) => {
      // 1. Insert employee
      const [emp] = await tx
        .insert(users)
        .values({
          orgId,
          isOrgAdmin: false,
          branchId: branchId || null,
          employeeCode,
          name,
          email,
          passwordHash,
          phone: phone || null,
          role: role.toLowerCase(),
          roleId: roleId || null,
          permissions:
            Array.isArray(customPermissions) && customPermissions.length > 0
              ? customPermissions
              : !roleId && Array.isArray(reqPermissions) && reqPermissions.length > 0
                ? reqPermissions
                : null,
          departmentId: departmentId || null,
          departmentName: resolvedDepartmentName,
          designation: designation || "Staff",
          managerId: managerId || null,
          managerName: resolvedManagerName,
          employmentType: employmentType || "Full-time",
          employmentStatus: employmentStatus || "active",
          startDate: startDate || new Date().toISOString().split("T")[0],
          probationEndDate: probationEndDate || null,
          dateOfBirth: dateOfBirth || null,
          gender: gender || null,
          maritalStatus: maritalStatus || null,
          personalEmail: personalEmail || null,
          currentAddress: currentAddress || null,
          emergencyContactName: emergencyContactName || null,
          emergencyContactRelationship: emergencyContactRelationship || null,
          emergencyContactPhone: emergencyContactPhone || null,
          baseSalary,
          allowances: computeAllowancesTotal(allowanceBreakdown, allowances),
          allowanceBreakdown: allowanceBreakdown || null,
          nrcNumber: nrcNumber || null,
          ssbNumber: ssbNumber || null,
          bankName: bankName || null,
          bankAccountHolderName: bankAccountHolderName || null,
          bankAccountNumber: bankAccountNumber || null,
          active: employmentStatus === "active",
          mustChangePassword: true,
        })
        .returning();

      // 2. Auto-allocate initial leave balances for the current calendar year from org leave_policies
      const currentYear = new Date().getFullYear();
      const orgPolicies = await tx
        .select({ leaveType: leavePolicies.leaveType, annualEntitlement: leavePolicies.annualEntitlement })
        .from(leavePolicies)
        .where(eq(leavePolicies.orgId, orgId));
      await tx.insert(leaveBalances).values(buildDefaultLeaveBalances(orgId, emp.id, currentYear, orgPolicies));

      return emp;
    });

    return reply.status(201).send({
      message: "Employee provisioned successfully with standard annual leave allocations",
      employee: {
        id: newEmployee.id,
        employeeCode: newEmployee.employeeCode,
        version: newEmployee.version,
        name: newEmployee.name,
        email: newEmployee.email,
        role: newEmployee.role,
        roleId: newEmployee.roleId,
        permissions: newEmployee.permissions,
        customPermissions: newEmployee.permissions,
        department: newEmployee.departmentName,
        designation: newEmployee.designation,
        reportingManager: newEmployee.managerName,
        baseSalary: newEmployee.baseSalary,
        currency: "MMK",
        startDate: newEmployee.startDate,
        mustChangePassword: newEmployee.mustChangePassword,
      },
    });
  });


  // 3. Update Employee Profile (HR & Admin Only - With Optimistic Concurrency Control)
  app.put<{
    Params: { id: string };
    Body: {
      name?: string;
      email?: string;
      phone?: string;
      role?: string;
      roleId?: string;
      customPermissions?: string[];
      permissions?: string[];
      departmentId?: string;
      branchId?: string | null;
      designation?: string;
      managerId?: string | null;
      employmentType?: string;
      employmentStatus?: string;
      startDate?: string;
      probationEndDate?: string | null;
      dateOfBirth?: string | null;
      gender?: string | null;
      maritalStatus?: string | null;
      personalEmail?: string | null;
      currentAddress?: string | null;
      emergencyContactName?: string | null;
      emergencyContactRelationship?: string | null;
      emergencyContactPhone?: string | null;
      nrcNumber?: string | null;
      ssbNumber?: string | null;
      bankName?: string | null;
      bankAccountHolderName?: string | null;
      bankAccountNumber?: string | null;
      baseSalary?: string;
      allowances?: string;
      allowanceBreakdown?: AllowanceBreakdown | null;
      active?: boolean;
      version?: number;
    };
  }>("/:id", { preHandler: [authenticate, authorizeRoleOrPermission(["admin", "hr", "c_level"], ["employees:manage"])] }, async (request, reply) => {
    const { id } = request.params;
    const orgId = request.user.orgId;
    const body = request.body || {};

    const [existing] = await db
      .select()
      .from(users)
      .where(and(eq(users.id, id), orgId ? eq(users.orgId, orgId) : undefined))
      .limit(1);

    if (!existing) {
      return reply.status(404).send({ message: "Employee not found" });
    }

    // OCC Version Check
    if (typeof body.version === "number" && existing.version !== body.version) {
      return reply.status(409).send({
        statusCode: 409,
        error: "Conflict",
        message: "Data has been modified by another user. Please refresh the page to load the latest changes.",
        currentVersion: existing.version,
      });
    }

    let resolvedDepartmentName = existing.departmentName;
    if (body.departmentId && body.departmentId !== existing.departmentId) {
      const [dept] = await db.select().from(departments).where(eq(departments.id, body.departmentId)).limit(1);
      if (dept) resolvedDepartmentName = dept.name;
    }

    let resolvedManagerName = existing.managerName;
    if (body.managerId === null) {
      resolvedManagerName = null;
    } else if (body.managerId && body.managerId !== existing.managerId) {
      const [mgr] = await db.select().from(users).where(eq(users.id, body.managerId)).limit(1);
      if (mgr) resolvedManagerName = mgr.name;
    }

    let nextStatus = body.employmentStatus ?? existing.employmentStatus;
    if (body.employmentStatus === undefined && typeof body.active === "boolean") {
      if (!body.active && existing.employmentStatus === "active") {
        nextStatus = "suspended";
      } else if (body.active && existing.employmentStatus === "suspended") {
        nextStatus = "active";
      }
    }

    const isDeactivating =
      nextStatus === "resigned" ||
      nextStatus === "terminated" ||
      nextStatus === "suspended";
    const nextActive = isDeactivating
      ? false
      : nextStatus === "active" && body.employmentStatus === "active"
        ? true
        : typeof body.active === "boolean"
          ? body.active
          : existing.active;

    const nextAllowances =
      body.allowanceBreakdown !== undefined
        ? computeAllowancesTotal(body.allowanceBreakdown, body.allowances ?? existing.allowances ?? "0.00")
        : body.allowances ?? existing.allowances;

    const updateCondition =
      typeof body.version === "number"
        ? and(eq(users.id, id), eq(users.version, body.version))
        : eq(users.id, id);

    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(users)
        .set({
          name: body.name ?? existing.name,
          email: body.email ?? existing.email,
          phone: body.phone !== undefined ? body.phone : existing.phone,
          role: body.role ? body.role.toLowerCase() : existing.role,
          roleId: body.roleId !== undefined ? body.roleId : existing.roleId,
          permissions: body.customPermissions ?? body.permissions ?? existing.permissions,
          departmentId: body.departmentId ?? existing.departmentId,
          departmentName: resolvedDepartmentName,
          branchId: body.branchId !== undefined ? body.branchId : existing.branchId,
          designation: body.designation ?? existing.designation,
          managerId: body.managerId !== undefined ? body.managerId : existing.managerId,
          managerName: resolvedManagerName,
          employmentType: body.employmentType ?? existing.employmentType,
          employmentStatus: nextStatus,
          startDate: body.startDate ?? existing.startDate,
          probationEndDate: body.probationEndDate !== undefined ? body.probationEndDate : existing.probationEndDate,
          dateOfBirth: body.dateOfBirth !== undefined ? body.dateOfBirth : existing.dateOfBirth,
          gender: body.gender !== undefined ? body.gender : existing.gender,
          maritalStatus: body.maritalStatus !== undefined ? body.maritalStatus : existing.maritalStatus,
          personalEmail: body.personalEmail !== undefined ? body.personalEmail : existing.personalEmail,
          currentAddress: body.currentAddress !== undefined ? body.currentAddress : existing.currentAddress,
          emergencyContactName: body.emergencyContactName !== undefined ? body.emergencyContactName : existing.emergencyContactName,
          emergencyContactRelationship: body.emergencyContactRelationship !== undefined ? body.emergencyContactRelationship : existing.emergencyContactRelationship,
          emergencyContactPhone: body.emergencyContactPhone !== undefined ? body.emergencyContactPhone : existing.emergencyContactPhone,
          nrcNumber: body.nrcNumber !== undefined ? body.nrcNumber : existing.nrcNumber,
          ssbNumber: body.ssbNumber !== undefined ? body.ssbNumber : existing.ssbNumber,
          bankName: body.bankName !== undefined ? body.bankName : existing.bankName,
          bankAccountHolderName: body.bankAccountHolderName !== undefined ? body.bankAccountHolderName : existing.bankAccountHolderName,
          bankAccountNumber: body.bankAccountNumber !== undefined ? body.bankAccountNumber : existing.bankAccountNumber,
          baseSalary: body.baseSalary ?? existing.baseSalary,
          allowances: nextAllowances,
          allowanceBreakdown: body.allowanceBreakdown !== undefined ? body.allowanceBreakdown : existing.allowanceBreakdown,
          active: nextActive,
          version: sql`${users.version} + 1`,
          updatedAt: new Date(),
        })
        .where(updateCondition)
        .returning();

      if (row && !nextActive) {
        await tx
          .update(refreshTokens)
          .set({ isRevoked: true })
          .where(eq(refreshTokens.userId, id));
      }

      return row;
    });

    if (!updated) {
      const [current] = await db.select().from(users).where(eq(users.id, id)).limit(1);
      if (current) {
        return reply.status(409).send({
          statusCode: 409,
          error: "Conflict",
          message: "Data has been modified by another user. Please refresh the page to load the latest changes.",
          currentVersion: current.version,
        });
      }
      return reply.status(404).send({ message: "Employee not found" });
    }

    return reply.send({
      message: "Employee updated successfully",
      employee: {
        id: updated.id,
        employeeCode: updated.employeeCode,
        version: updated.version,
        name: updated.name,
        email: updated.email,
        role: updated.role,
        roleId: updated.roleId,
        permissions: updated.permissions,
        customPermissions: updated.permissions,
        department: updated.departmentName,
        designation: updated.designation,
        reportingManager: updated.managerName,
        employmentType: updated.employmentType,
        employmentStatus: updated.employmentStatus,
        baseSalary: updated.baseSalary,
        allowances: updated.allowances,
        allowanceBreakdown: updated.allowanceBreakdown,
        currency: "MMK",
        active: updated.active,
      },
    });
  });

  // 4. Bulk Import Employees (HR & Admin Only)
  app.post<{
    Body: {
      employees: Array<{
        name: string;
        email: string;
        employeeCode?: string;
        phone?: string;
        nrcNumber?: string;
        dateOfBirth?: string;
        gender?: string;
        maritalStatus?: string;
        personalEmail?: string;
        currentAddress?: string;
        emergencyContactName?: string;
        emergencyContactRelationship?: string;
        emergencyContactPhone?: string;
        designation?: string;
        departmentName?: string;
        branchName?: string;
        employmentType?: string;
        startDate?: string;
        probationEndDate?: string;
        managerEmail?: string;
        managerCode?: string;
        role?: string;
        baseSalary?: string | number;
        transportAllowance?: string | number;
        mealAllowance?: string | number;
        otherAllowance?: string | number;
        bankName?: string;
        bankAccountHolderName?: string;
        bankAccountNumber?: string;
      }>;
    };
  }>("/bulk", { preHandler: [authenticate, authorizeRoleOrPermission(["admin", "hr", "c_level"], ["employees:manage"])] }, async (request, reply) => {
    const orgId = request.user.orgId;
    if (!orgId) {
      return reply.status(400).send({ message: "Organization ID is required" });
    }

    const rows = request.body?.employees;
    if (!Array.isArray(rows) || rows.length === 0) {
      return reply.status(400).send({ message: "employees array is required and cannot be empty" });
    }
    if (rows.length > 500) {
      return reply.status(400).send({ message: "Maximum 500 employees per bulk import batch" });
    }

    const [orgDepts, orgBranches, existingUsers] = await Promise.all([
      db.select().from(departments).where(eq(departments.orgId, orgId)),
      db.select().from(officeLocations).where(eq(officeLocations.orgId, orgId)),
      db.select({ id: users.id, email: users.email, employeeCode: users.employeeCode, name: users.name }).from(users),
    ]);

    const deptByName = new Map(orgDepts.map((d) => [d.name.toLowerCase(), d]));
    const branchByName = new Map(orgBranches.map((b) => [b.name.toLowerCase(), b]));
    const usedEmails = new Set(existingUsers.map((u) => u.email.toLowerCase()));
    const usedCodes = new Set(existingUsers.map((u) => u.employeeCode.toLowerCase()));
    const userByEmail = new Map(existingUsers.map((u) => [u.email.toLowerCase(), u]));
    const userByCode = new Map(existingUsers.map((u) => [u.employeeCode.toLowerCase(), u]));

    const skipped: Array<{ row: number; email?: string; reason: string }> = [];
    const credentials: Array<{ name: string; email: string; employeeCode: string; tempPassword: string }> = [];
    const currentYear = new Date().getFullYear();

    const orgPolicies = await db
      .select({ leaveType: leavePolicies.leaveType, annualEntitlement: leavePolicies.annualEntitlement })
      .from(leavePolicies)
      .where(eq(leavePolicies.orgId, orgId));

    await db.transaction(async (tx) => {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const rowNum = i + 1;
        const cleanName = row.name?.trim();
        const cleanEmail = row.email?.trim().toLowerCase();

        if (!cleanName || !cleanEmail) {
          skipped.push({ row: rowNum, email: row.email, reason: "Missing required name or email" });
          continue;
        }
        if (usedEmails.has(cleanEmail)) {
          skipped.push({ row: rowNum, email: cleanEmail, reason: "Duplicate email already exists" });
          continue;
        }

        let code = row.employeeCode?.trim() || `EMP-${Math.floor(10000 + Math.random() * 89999)}`;
        while (usedCodes.has(code.toLowerCase())) {
          code = `EMP-${Math.floor(10000 + Math.random() * 89999)}`;
        }

        usedEmails.add(cleanEmail);
        usedCodes.add(code.toLowerCase());

        const tempPassword = generateTempPassword();
        const passwordHash = await bcrypt.hash(tempPassword, 10);

        const dept = row.departmentName ? deptByName.get(row.departmentName.trim().toLowerCase()) : undefined;
        const branch = row.branchName ? branchByName.get(row.branchName.trim().toLowerCase()) : undefined;
        const mgr =
          (row.managerEmail && userByEmail.get(row.managerEmail.trim().toLowerCase())) ||
          (row.managerCode && userByCode.get(row.managerCode.trim().toLowerCase())) ||
          undefined;

        const breakdown: AllowanceBreakdown = {
          transport: Number(row.transportAllowance) || 0,
          meal: Number(row.mealAllowance) || 0,
          other: Number(row.otherAllowance) || 0,
        };
        const totalAllowances = computeAllowancesTotal(breakdown, "0.00");

        const [inserted] = await tx
          .insert(users)
          .values({
            orgId,
            isOrgAdmin: false,
            branchId: branch?.id || null,
            employeeCode: code,
            name: cleanName,
            email: cleanEmail,
            passwordHash,
            mustChangePassword: true,
            phone: row.phone?.trim() || null,
            role: (row.role || "employee").toLowerCase(),
            departmentId: dept?.id || null,
            departmentName: dept?.name || row.departmentName?.trim() || null,
            designation: row.designation?.trim() || "Staff",
            managerId: mgr?.id || null,
            managerName: mgr?.name || null,
            employmentType: row.employmentType?.trim() || "Full-time",
            employmentStatus: "active",
            startDate: row.startDate || new Date().toISOString().split("T")[0],
            probationEndDate: row.probationEndDate || null,
            dateOfBirth: row.dateOfBirth || null,
            gender: row.gender?.trim() || null,
            maritalStatus: row.maritalStatus?.trim() || null,
            personalEmail: row.personalEmail?.trim() || null,
            currentAddress: row.currentAddress?.trim() || null,
            emergencyContactName: row.emergencyContactName?.trim() || null,
            emergencyContactRelationship: row.emergencyContactRelationship?.trim() || null,
            emergencyContactPhone: row.emergencyContactPhone?.trim() || null,
            nrcNumber: row.nrcNumber?.trim() || null,
            bankName: row.bankName?.trim() || null,
            bankAccountHolderName: row.bankAccountHolderName?.trim() || null,
            bankAccountNumber: row.bankAccountNumber?.trim() || null,
            baseSalary: String(Number(row.baseSalary) || 0),
            allowances: totalAllowances,
            allowanceBreakdown: breakdown,
            active: true,
          })
          .returning({ id: users.id, name: users.name, email: users.email, employeeCode: users.employeeCode });

        await tx.insert(leaveBalances).values(buildDefaultLeaveBalances(orgId, inserted.id, currentYear, orgPolicies));

        userByEmail.set(inserted.email.toLowerCase(), inserted);
        userByCode.set(inserted.employeeCode.toLowerCase(), inserted);
        credentials.push({
          name: inserted.name,
          email: inserted.email,
          employeeCode: inserted.employeeCode,
          tempPassword,
        });
      }
    });

    return reply.status(201).send({
      message: `Bulk import completed: ${credentials.length} created, ${skipped.length} skipped`,
      createdCount: credentials.length,
      skippedCount: skipped.length,
      skipped,
      credentials,
    });
  });
};
