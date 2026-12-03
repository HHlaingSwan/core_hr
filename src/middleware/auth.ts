import { FastifyRequest, FastifyReply } from "fastify";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/index";
import { users } from "../db/schema/users";
import { roles as rolesTable, rolePermissions, userRoles } from "../db/schema/permissions";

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

export const ESS_ONLY_PERMISSIONS = new Set<string>([
  "attendance:punch",
  "attendance:view",
  "attendance:manage",
  "leaves:apply",
  "leaves:view",
  "payroll:view",
  "claims:submit",
  "claims:view",
  "announcements:view",
]);

export function hasWebDashboardPermissions(permissions: string[] = []): boolean {
  return permissions.some((code) => !ESS_ONLY_PERMISSIONS.has(code));
}

export interface EffectivePermissionsResult {
  role: string;
  roleId: string | null;
  roleIds: string[];
  isCustomRole: boolean;
  isOrgAdmin: boolean;
  hasDirectPermissions: boolean;
  hasExplicitPolicy: boolean;
  permissions: string[];
}

/**
 * Resolves a user's combined permissions strictly from their assigned roles
 * in `user_roles` -> `role_permissions` (with fallback to legacy `users.roleId` if unmigrated).
 */
export async function getUserEffectivePermissions(
  userId: string
): Promise<EffectivePermissionsResult> {
  const [user] = await db
    .select({
      role: users.role,
      roleId: users.roleId,
      isOrgAdmin: users.isOrgAdmin,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user) {
    return {
      role: "employee",
      roleId: null,
      roleIds: [],
      isCustomRole: false,
      isOrgAdmin: false,
      hasDirectPermissions: false,
      hasExplicitPolicy: false,
      permissions: [],
    };
  }

  // 1. Fetch all assigned roles from user_roles junction table
  let assignedRoles = await db
    .select({
      roleId: rolesTable.id,
      isSystemDefault: rolesTable.isSystemDefault,
    })
    .from(userRoles)
    .innerJoin(rolesTable, eq(userRoles.roleId, rolesTable.id))
    .where(eq(userRoles.userId, userId));

  // Fallback for pre-migration rows that still only have users.roleId set
  if (assignedRoles.length === 0 && user.roleId) {
    const legacyRole = await db
      .select({
        roleId: rolesTable.id,
        isSystemDefault: rolesTable.isSystemDefault,
      })
      .from(rolesTable)
      .where(eq(rolesTable.id, user.roleId))
      .limit(1);
    assignedRoles = legacyRole;
  }

  const roleIds = assignedRoles.map((r) => r.roleId);
  const isCustomRole = assignedRoles.some((r) => !r.isSystemDefault);
  const permSet = new Set<string>();

  if (roleIds.length > 0) {
    const rolePerms = await db
      .select({ permissionCode: rolePermissions.permissionCode })
      .from(rolePermissions)
      .where(inArray(rolePermissions.roleId, roleIds));

    for (const rp of rolePerms) {
      permSet.add(rp.permissionCode);
    }
  }

  // Multi-role or custom-role users strictly follow their assigned role permissions
  const hasExplicitPolicy = isCustomRole || roleIds.length > 1;

  return {
    role: user.role,
    roleId: roleIds[0] ?? user.roleId ?? null,
    roleIds,
    isCustomRole,
    isOrgAdmin: Boolean(user.isOrgAdmin) || user.role === "org_admin",
    hasDirectPermissions: false,
    hasExplicitPolicy,
    permissions: Array.from(permSet),
  };
}

function matchesBaseRole(userRole: string, allowedRoles: string[]): boolean {
  const normalized = [userRole];
  if (userRole === "finance") normalized.push("payroll");
  if (userRole === "payroll") normalized.push("finance");
  return allowedRoles.some((r) => normalized.includes(r));
}

/**
 * Shared check supporting both canonical permissions and legacy base role fallback.
 */
export async function hasRoleOrPermission(
  userId: string,
  allowedRoles: string[],
  requiredPermissions: string[],
  options?: { isJwtOrgAdmin?: boolean; fallbackOnEmptyRoleId?: boolean }
): Promise<boolean> {
  if (options?.isJwtOrgAdmin) {
    return true;
  }

  const effective = await getUserEffectivePermissions(userId);
  if (effective.isOrgAdmin || effective.permissions.includes("*")) {
    return true;
  }

  if (requiredPermissions.some((code) => effective.permissions.includes(code))) {
    return true;
  }

  // Strictly enforce explicit permissions when user has roleId/permissions,
  // unless caller permits legacy role fallback when permissions haven't matched.
  if (!effective.hasExplicitPolicy || options?.fallbackOnEmptyRoleId) {
    return matchesBaseRole(effective.role, allowedRoles);
  }

  return false;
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
export function authorizePermission(permissionCodes: string | string[]) {
  const required = Array.isArray(permissionCodes) ? permissionCodes : [permissionCodes];
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: "You do not have permission to access this resource",
      });
    }

    // Organization Administrator always holds full administrative privileges
    if (Boolean(request.user.isOrgAdmin) || request.user.role === "org_admin") {
      return;
    }

    const effective = await getUserEffectivePermissions(request.user.userId);
    if (
      effective.isOrgAdmin ||
      effective.permissions.includes("*") ||
      required.some((code) => effective.permissions.includes(code))
    ) {
      return;
    }

    return reply.status(403).send({
      statusCode: 403,
      error: "Forbidden",
      message: `Access denied. Requires '${required.join("' or '")}' permission assigned by your Organization Administrator.`,
    });
  };
}

/**
 * Hybrid PBAC Guard:
 * Checks effective permissions (direct + assigned roleId) first,
 * with safe fallback to base roles for legacy accounts without explicit policy.
 */
export function authorizeRoleOrPermission(roles: string[], permissions: string[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      return reply.status(403).send({
        statusCode: 403,
        error: "Forbidden",
        message: "You do not have permission to access this resource",
      });
    }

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

    const allowed = await hasRoleOrPermission(request.user.userId, roles, permissions, {
      isJwtOrgAdmin: Boolean(request.user.isOrgAdmin) || request.user.role === "org_admin",
    });

    if (allowed) {
      return;
    }

    return reply.status(403).send({
      statusCode: 403,
      error: "Forbidden",
      message: `Access denied. Requires '${permissions.join("' or '")}' permission.`,
    });
  };
}
