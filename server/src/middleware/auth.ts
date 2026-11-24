import { FastifyRequest, FastifyReply } from "fastify";
import { eq, and } from "drizzle-orm";
import { db } from "../db/index";
import { users } from "../db/schema/users";
import { rolePermissions, permissions } from "../db/schema/permissions";

export interface JwtPayload {
  userId: string;
  email: string;
  role: string;
  name: string;
  orgId?: string;
  branchId?: string;
  isOrgAdmin?: boolean;
  jti?: string;
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: JwtPayload;
    user: JwtPayload;
  }
}

export async function authenticate(request: FastifyRequest, reply: FastifyReply) {
  try {
    await request.jwtVerify();
  } catch (err) {
    return reply.status(401).send({
      statusCode: 401,
      error: "Unauthorized",
      message: "Invalid or expired access token",
    });
  }
}

export function authorize(roles: string[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: "You do not have permission to access this resource",
      });
    }

    // 1. Strict platform SuperAdmin route check
    if (roles.includes("superadmin")) {
      if (request.user.role === "superadmin") {
        return;
      }
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: "Platform SuperAdmin access required",
      });
    }

    // 2. Organization Administrator holds full master access to all tenant endpoints
    if (Boolean(request.user.isOrgAdmin) || request.user.role === "org_admin") {
      return;
    }

    // 3. Normalize roles (alias finance and payroll for backwards compatibility)
    const userRole = request.user.role;
    const normalizedUserRoles = [userRole];
    if (userRole === "finance") normalizedUserRoles.push("payroll");
    if (userRole === "payroll") normalizedUserRoles.push("finance");

    const isAuthorized = roles.some((r) => normalizedUserRoles.includes(r));

    if (!isAuthorized) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: "You do not have permission to access this resource",
      });
    }
  };
}

/**
 * Strict Granular Permission Guard:
 * Grants access if:
 * 1. User is Organization Administrator (isOrgAdmin: true or role: 'org_admin')
 * 2. User has direct custom permission in users.permissions (e.g. ['notifications:send'])
 * 3. User's assigned role includes the required permission code
 */
export function authorizePermission(permissionCode: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: "You do not have permission to access this resource",
      });
    }

    // Organization Administrator always holds full broadcast and administrative privileges
    if (Boolean(request.user.isOrgAdmin) || request.user.role === "org_admin") {
      return;
    }

    // Query user profile to inspect direct custom permissions and role mapping
    const [user] = await db
      .select({
        permissions: users.permissions,
        roleId: users.roleId,
      })
      .from(users)
      .where(eq(users.id, request.user.userId))
      .limit(1);

    const directPermissions = user?.permissions || [];
    if (directPermissions.includes(permissionCode)) {
      return;
    }

    // Check permissions granted via assigned role
    if (user?.roleId) {
      const [rolePerm] = await db
        .select({ id: rolePermissions.id })
        .from(rolePermissions)
        .where(
          and(
            eq(rolePermissions.roleId, user.roleId),
            eq(rolePermissions.permissionCode, permissionCode)
          )
        )
        .limit(1);

      if (rolePerm) {
        return;
      }
    }

    return reply.status(403).send({
      statusCode: 403,
      error: "Forbidden",
      message: `Access denied. Requires '${permissionCode}' permission assigned by your Organization Administrator.`,
    });
  };
}
