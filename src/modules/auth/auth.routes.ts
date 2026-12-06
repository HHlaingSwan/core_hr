import { FastifyInstance, FastifyPluginAsync } from "fastify";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { and, eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { users, refreshTokens, departments } from "../../db/schema/users.js";
import { organizations } from "../../db/schema/organizations.js";
import { officeLocations } from "../../db/schema/attendance.js";
import { validateAvatarUrl } from "../../utils/avatar.js";
import {
  authenticate,
  getUserEffectivePermissions,
} from "../../middleware/auth.js";

// SHA-256 token hashing helper to protect refresh tokens at rest
function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function formatUserRole(role: string, isOrgAdmin: boolean): string {
  const r = (role || "employee").toLowerCase();
  if (r === "superadmin") return "SuperAdmin";
  if (isOrgAdmin || r === "org_admin" || r === "admin") return "Admin";
  if (r === "hr") return "HR";
  if (r === "manager") return "Manager";
  if (r === "payroll" || r === "finance") return "Payroll";
  if (r === "director" || r === "c_level") return r;
  return r === "employee" ? "Employee" : r;
}

export const authRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  // 1. Organization Registration (Web Portal Only)
  app.post<{
    Body: {
      orgName: string;
      orgCode: string;
      adminName: string;
      adminEmail: string;
      adminPassword: string;
      taxId?: string;
      phone?: string;
      address?: string;
      officeName?: string;
      officeLat?: string;
      officeLng?: string;
      officeRadius?: number;
    };
  }>("/register-org", async (request, reply) => {
    const {
      orgName,
      orgCode,
      adminName,
      adminEmail,
      adminPassword,
      taxId,
      phone,
      address,
      officeName,
      officeLat,
      officeLng,
      officeRadius,
    } = request.body || {};

    if (!orgName || !orgCode || !adminName || !adminEmail || !adminPassword) {
      return reply.status(400).send({
        message:
          "orgName, orgCode, adminName, adminEmail, and adminPassword are required",
      });
    }

    // Check unique email and org code
    const [existingUser] = await db
      .select()
      .from(users)
      .where(eq(users.email, adminEmail))
      .limit(1);

    if (existingUser) {
      return reply
        .status(409)
        .send({ message: "An account with this email already exists" });
    }

    const [existingOrg] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.code, orgCode.toUpperCase()))
      .limit(1);

    if (existingOrg) {
      return reply
        .status(409)
        .send({ message: "An organization with this code already exists" });
    }

    // Atomic organization onboarding via Drizzle Transaction
    const { org, execDept, adminUser, accessToken, refreshToken } =
      await db.transaction(async (tx) => {
        // 1. Create organization
        const [newOrg] = await tx
          .insert(organizations)
          .values({
            name: orgName,
            code: orgCode.toUpperCase(),
            currency: "MMK",
            taxId: taxId || null,
            phone: phone || null,
            address: address || null,
          })
          .returning();

        // 2. Create initial default departments
        const [newExecDept] = await tx
          .insert(departments)
          .values({
            orgId: newOrg.id,
            name: "Executive Management",
            code: "EXEC",
          })
          .returning();

        await tx.insert(departments).values([
          { orgId: newOrg.id, name: "Human Resources", code: "HR" },
          { orgId: newOrg.id, name: "Product Engineering", code: "ENG" },
          { orgId: newOrg.id, name: "Finance & Payroll", code: "FIN" },
        ]);

        // 3. Create primary office location (Default: Yangon HQ or passed coords)
        const [newHqOffice] = await tx
          .insert(officeLocations)
          .values({
            orgId: newOrg.id,
            name: officeName || `${orgName} - Head Office`,
            code: `${newOrg.code}-HQ`,
            latitude: officeLat || "16.8409000",
            longitude: officeLng || "96.1735000",
            radiusMeters: officeRadius || 300,
            address: address || "Yangon, Myanmar",
            isActive: true,
          })
          .returning();

        // 4. Create SuperAdmin User
        const passwordHash = await bcrypt.hash(adminPassword, 10);
        const [newAdminUser] = await tx
          .insert(users)
          .values({
            orgId: newOrg.id,
            isOrgAdmin: true,
            branchId: newHqOffice.id,
            employeeCode: `${newOrg.code}-0001`,
            name: adminName,
            email: adminEmail,
            passwordHash,
            phone: phone || null,
            role: "admin",
            departmentId: newExecDept.id,
            departmentName: newExecDept.name,
            designation: "Founder / Managing Director",
            employmentType: "Permanent",
            startDate: new Date().toISOString().split("T")[0],
          })
          .returning();

        const payload = {
          userId: newAdminUser.id,
          email: newAdminUser.email,
          role: newAdminUser.role,
          name: newAdminUser.name,
          orgId: newOrg.id,
          branchId: newHqOffice.id,
          isOrgAdmin: true,
        };

        const newAccessToken = app.jwt.sign(payload, { expiresIn: "1h" });
        const newRefreshToken = app.jwt.sign(
          { ...payload, jti: crypto.randomUUID() },
          { expiresIn: "7d" },
        );

        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + 7);

        // Store hashed refresh token
        await tx.insert(refreshTokens).values({
          userId: newAdminUser.id,
          tokenHash: hashToken(newRefreshToken),
          expiresAt,
        });

        return {
          org: newOrg,
          execDept: newExecDept,
          adminUser: newAdminUser,
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
        };
      });

    return reply.status(201).send({
      message: "Organization registered successfully",
      organization: {
        id: org.id,
        name: org.name,
        code: org.code,
        currency: org.currency,
      },
      accessToken,
      refreshToken,
      expiresIn: 3600,
      user: {
        id: adminUser.id,
        employeeCode: adminUser.employeeCode,
        fullName: adminUser.name,
        email: adminUser.email,
        role: "Admin",
        isOrgAdmin: true,
        department: execDept.name,
        designation: adminUser.designation,
      },
    });
  });

  // 2. Login (Mobile ESS & Web Dashboard)
  app.post<{
    Body: { email: string; password?: string; client?: "web" | "mobile" };
  }>("/login", async (request, reply) => {
    const { email, password, client } = request.body || {};

    if (!email) {
      return reply.status(400).send({ message: "Email is required" });
    }
    if (client && client !== "web" && client !== "mobile") {
      return reply.status(400).send({ message: "Invalid client platform" });
    }

    const [account] = await db
      .select({ user: users, branchName: officeLocations.name })
      .from(users)
      .leftJoin(
        officeLocations,
        and(eq(users.branchId, officeLocations.id), eq(users.orgId, officeLocations.orgId)),
      )
      .where(eq(users.email, email))
      .limit(1);
    const user = account?.user;

    if (!user) {
      return reply.status(401).send({ message: "Invalid email or password" });
    }

    if (!user.active) {
      return reply.status(403).send({
        message:
          "Account is deactivated. Please contact your HR administrator.",
      });
    }

    if (password) {
      const isMatch =
        user.mustChangePassword && !user.passwordHash.startsWith("$2")
          ? password === user.passwordHash
          : await bcrypt.compare(password, user.passwordHash);
      if (!isMatch) {
        return reply.status(401).send({ message: "Invalid email or password" });
      }
    }

    // Resolve merged permissions from direct users.permissions and assigned roleId
    const effective = await getUserEffectivePermissions(user.id);

    // Web and mobile share authentication. Route/data permissions determine
    // whether a user sees staff self-service or management capabilities.

    const roleCapitalized = formatUserRole(user.role, effective.isOrgAdmin);

    const payload = {
      userId: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
      orgId: user.orgId || undefined,
      branchId: user.branchId || undefined,
      isOrgAdmin: effective.isOrgAdmin,
    };

    const accessToken = app.jwt.sign(payload, { expiresIn: "1h" });
    const refreshToken = app.jwt.sign(
      { ...payload, jti: crypto.randomUUID() },
      { expiresIn: "7d" },
    );

    // Store hashed refresh token in DB
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    await db.insert(refreshTokens).values({
      userId: user.id,
      tokenHash: hashToken(refreshToken),
      expiresAt,
    });

    return reply.send({
      accessToken,
      refreshToken,
      expiresIn: 3600,
      user: {
        id: user.id,
        orgId: user.orgId,
        isOrgAdmin: effective.isOrgAdmin,
        branchId: user.branchId,
        branchName: account.branchName,
        employeeCode: user.employeeCode,
        fullName: user.name,
        gender: user.gender || undefined,
        email: user.email,
        phone: user.phone || "",
        avatarUrl: user.avatarUrl || undefined,
        role: roleCapitalized,
        roleId: effective.roleId,
        roleIds: effective.roleIds,
        department: user.departmentName || "General",
        designation:
          user.designation ||
          (roleCapitalized === "Employee" ? "Staff" : roleCapitalized),
        permissions: effective.permissions,
        mustChangePassword: user.mustChangePassword,
        tempPassword: user.tempPassword || undefined,
        joinDate: user.startDate || new Date().toISOString().split("T")[0],
        reportingManagerName: user.managerName || undefined,
        nrcNumber: user.nrcNumber || undefined,
        ssbNumber: user.ssbNumber || undefined,
      },
    });
  });

  // 3. Get current user profile
  app.get("/me", { preHandler: [authenticate] }, async (request, reply) => {
    const userId = request.user.userId;
    const [account] = await db
      .select({ user: users, branchName: officeLocations.name })
      .from(users)
      .leftJoin(
        officeLocations,
        and(eq(users.branchId, officeLocations.id), eq(users.orgId, officeLocations.orgId)),
      )
      .where(eq(users.id, userId))
      .limit(1);
    const user = account?.user;

    if (!user) {
      return reply.status(404).send({ message: "User not found" });
    }

    const effective = await getUserEffectivePermissions(user.id);
    const roleCapitalized = formatUserRole(user.role, effective.isOrgAdmin);

    return reply.send({
      id: user.id,
      orgId: user.orgId,
      isOrgAdmin: effective.isOrgAdmin,
      branchId: user.branchId,
      branchName: account.branchName,
      employeeCode: user.employeeCode,
      fullName: user.name,
      email: user.email,
      phone: user.phone || "",
      avatarUrl: user.avatarUrl || undefined,
      role: roleCapitalized,
      roleId: effective.roleId,
      roleIds: effective.roleIds,
      department: user.departmentName || "General",
      designation:
        user.designation ||
        (roleCapitalized === "Employee" ? "Staff" : roleCapitalized),
      permissions: effective.permissions,
      mustChangePassword: user.mustChangePassword,
      joinDate: user.startDate || new Date().toISOString().split("T")[0],
      probationEndDate: user.probationEndDate || undefined,
      employmentType: user.employmentType || "Full-time",
      employmentStatus: user.employmentStatus || "active",
      reportingManagerName: user.managerName || undefined,
      nrcNumber: user.nrcNumber || undefined,
      ssbNumber: user.ssbNumber || undefined,
      dateOfBirth: user.dateOfBirth || undefined,
      gender: user.gender || undefined,
      maritalStatus: user.maritalStatus || undefined,
      personalEmail: user.personalEmail || undefined,
      currentAddress: user.currentAddress || undefined,
      emergencyContactName: user.emergencyContactName || undefined,
      emergencyContactRelationship: user.emergencyContactRelationship || undefined,
      emergencyContactPhone: user.emergencyContactPhone || undefined,
      bankName: user.bankName || undefined,
      bankAccountHolderName: user.bankAccountHolderName || undefined,
      bankAccountNumber: user.bankAccountNumber || undefined,
      baseSalary: user.baseSalary || "0.00",
      allowances: user.allowances || "0.00",
      allowanceBreakdown: user.allowanceBreakdown || undefined,
    });
  });

  // 3b. Self-Service Profile Update (Phone, Current Address, Profile Photo only)
  app.patch<{
    Body: {
      phone?: string;
      currentAddress?: string;
      avatarUrl?: string;
    };
  }>("/me", { preHandler: [authenticate] }, async (request, reply) => {
    const userId = request.user.userId;
    const { phone, currentAddress, avatarUrl } = request.body || {};

    const avatarError = validateAvatarUrl(avatarUrl);
    if (avatarError) {
      return reply.status(400).send({ message: avatarError });
    }

    const updatePayload: Record<string, any> = { updatedAt: new Date() };
    if (phone !== undefined) updatePayload.phone = phone.trim() || null;
    if (currentAddress !== undefined) updatePayload.currentAddress = currentAddress.trim() || null;
    if (avatarUrl !== undefined) updatePayload.avatarUrl = avatarUrl.trim() || null;

    const [updated] = await db
      .update(users)
      .set(updatePayload)
      .where(eq(users.id, userId))
      .returning({
        id: users.id,
        phone: users.phone,
        currentAddress: users.currentAddress,
        avatarUrl: users.avatarUrl,
      });

    if (!updated) {
      return reply.status(404).send({ message: "User not found" });
    }

    return reply.send({
      message: "Profile updated successfully",
      profile: {
        id: updated.id,
        phone: updated.phone || "",
        currentAddress: updated.currentAddress || "",
        avatarUrl: updated.avatarUrl || undefined,
      },
    });
  });

  // 4. Change password
  app.post<{
    Body: { newPassword: string };
  }>(
    "/change-password",
    { preHandler: [authenticate] },
    async (request, reply) => {
      const userId = request.user.userId;
      const { newPassword } = request.body || {};

      if (!newPassword || newPassword.length < 8) {
        return reply
          .status(400)
          .send({ message: "Password must be at least 8 characters" });
      }

      const passwordHash = await bcrypt.hash(newPassword, 10);
      const [updated] = await db
        .update(users)
        .set({
          passwordHash,
          mustChangePassword: false,
          tempPassword: null,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId))
        .returning();

      if (!updated) {
        return reply.status(404).send({ message: "User not found" });
      }

      return reply.send({ message: "Password updated successfully" });
    },
  );

  // 5. Refresh token (supports both /refresh-token and /refresh)
  const handleRefreshToken = async (request: any, reply: any) => {
    const { refreshToken } = request.body || {};

    if (!refreshToken) {
      return reply.status(400).send({ message: "Refresh token is required" });
    }

    try {
      const decoded = app.jwt.verify<{
        userId: string;
        email: string;
        role: string;
        name: string;
        orgId?: string;
        branchId?: string;
        isOrgAdmin?: boolean;
      }>(refreshToken);

      const [storedToken] = await db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.tokenHash, hashToken(refreshToken)))
        .limit(1);

      if (!storedToken || storedToken.isRevoked) {
        return reply
          .status(401)
          .send({ message: "Invalid or revoked refresh token" });
      }

      const payload = {
        userId: decoded.userId,
        email: decoded.email,
        role: decoded.role,
        name: decoded.name,
        orgId: decoded.orgId,
        branchId: decoded.branchId,
        isOrgAdmin: decoded.isOrgAdmin,
      };

      const newAccessToken = app.jwt.sign(payload, { expiresIn: "1h" });
      const newRefreshToken = app.jwt.sign(
        { ...payload, jti: crypto.randomUUID() },
        { expiresIn: "7d" },
      );

      // Rotate hashed token in DB
      await db
        .update(refreshTokens)
        .set({ tokenHash: hashToken(newRefreshToken) })
        .where(eq(refreshTokens.id, storedToken.id));

      return reply.send({
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        expiresIn: 3600,
      });
    } catch {
      return reply.status(401).send({ message: "Invalid refresh token" });
    }
  };

  app.post("/refresh-token", handleRefreshToken);
  app.post("/refresh", handleRefreshToken);

  // 5. Logout
  app.post("/logout", async (_request, reply) => {
    return reply.send({ message: "Logged out successfully" });
  });
};
