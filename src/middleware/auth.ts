import { FastifyRequest, FastifyReply } from "fastify";
import { sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { cacheService } from "../services/cache.service.js";

const USER_PERMS_CACHE_TTL_SECONDS = 300;

export async function invalidateUserPermissionsCache(userId?: string): Promise<void> {
  if (userId) {
    await cacheService.del(`omni:auth:perms:${userId}`);
  } else {
    await cacheService.invalidatePattern("omni:auth:perms:*");
  }
}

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
  hasExplicitPolicy: boolean;
  permissions: string[];
}

/**
 * Resolves a user's combined permissions strictly from their assigned roles
 * in `user_roles` -> `role_permissions` (with fallback to legacy `users.roleId` if unmigrated).
 * Uses per-request memoization + cacheService (Redis or bounded L1 TTL) and collapses
 * cold misses into a single SQL query.
 */
export async function getUserEffectivePermissions(
  userId: string,
  request?: FastifyRequest,
): Promise<EffectivePermissionsResult> {
  if (request?.effectivePermissions && request.user?.userId === userId) {
    return request.effectivePermissions;
  }

  const cacheKey = `omni:auth:perms:${userId}`;
  const cached = await cacheService.get<EffectivePermissionsResult>(cacheKey);
  if (cached) {
    if (request && request.user?.userId === userId) {
      request.effectivePermissions = cached;
    }
    return cached;
  }

  const rows = await db.execute<{
    role: string;
    role_id: string | null;
    is_org_admin: boolean;
    role_ids: string[] | null;
    has_custom_role: boolean | null;
    permissions: string[] | null;
  }>(sql`
    SELECT
      u.role,
      u.role_id,
      u.is_org_admin,
      coalesce(
        array_agg(DISTINCT r.id) FILTER (WHERE r.id IS NOT NULL),
        '{}'::uuid[]
      ) AS role_ids,
      coalesce(bool_or(r.is_system_default = false), false) AS has_custom_role,
      coalesce(
        array_agg(DISTINCT rp.permission_code) FILTER (WHERE rp.permission_code IS NOT NULL),
        '{}'::text[]
      ) AS permissions
    FROM users u
    LEFT JOIN user_roles ur ON ur.user_id = u.id
    LEFT JOIN roles r ON r.id = ur.role_id OR (ur.role_id IS NULL AND r.id = u.role_id)
    LEFT JOIN role_permissions rp ON rp.role_id = r.id
    WHERE u.id = ${userId}
    GROUP BY u.id, u.role, u.role_id, u.is_org_admin
    LIMIT 1
  `);

  const row = rows[0];
  if (!row) {
    return {
      role: "employee",
      roleId: null,
      roleIds: [],
      isCustomRole: false,
      isOrgAdmin: false,
      hasExplicitPolicy: false,
      permissions: [],
    };
  }

  const roleIds = Array.isArray(row.role_ids) ? row.role_ids.filter(Boolean) : [];
  const permissions = Array.isArray(row.permissions) ? row.permissions.filter(Boolean) : [];
  const isCustomRole = Boolean(row.has_custom_role);

  // Enforce explicit role_permissions whenever the user holds a custom role,
  // multiple roles, or any persisted role_permissions rows.
  const hasExplicitPolicy = isCustomRole || roleIds.length > 1 || permissions.length > 0;

  const result: EffectivePermissionsResult = {
    role: row.role,
    roleId: roleIds[0] ?? row.role_id ?? null,
    roleIds,
    isCustomRole,
    isOrgAdmin: Boolean(row.is_org_admin) || row.role === "org_admin",
    hasExplicitPolicy,
    permissions,
  };
  await cacheService.set(cacheKey, result, USER_PERMS_CACHE_TTL_SECONDS);
  if (request && request.user?.userId === userId) {
    request.effectivePermissions = result;
  }
  return result;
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
  options?: { isJwtOrgAdmin?: boolean; request?: FastifyRequest },
): Promise<boolean> {
  if (options?.isJwtOrgAdmin) {
    return true;
  }

  const effective = await getUserEffectivePermissions(userId, options?.request);
  if (effective.isOrgAdmin || effective.permissions.includes("*")) {
    return true;
  }

  if (requiredPermissions.some((code) => effective.permissions.includes(code))) {
    return true;
  }

  // Strictly enforce explicit permissions; legacy roles remain a fallback only
  // for accounts without an explicit policy.
  if (!effective.hasExplicitPolicy) {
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

declare module "fastify" {
  interface FastifyRequest {
    effectivePermissions?: EffectivePermissionsResult;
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

    // 3. Preserve the finance/payroll legacy alias in both authorization paths.
    if (!matchesBaseRole(request.user.role, roles)) {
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
 * 2. User's assigned role includes the required permission code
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

    const effective = await getUserEffectivePermissions(request.user.userId, request);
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
 * Checks effective permissions from assigned roles first,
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
      request,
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

export function hasAnyEffectivePermission(
  effective: { isOrgAdmin: boolean; permissions: string[] },
  codes: string[],
): boolean {
  if (effective.isOrgAdmin || effective.permissions.includes("*")) {
    return true;
  }
  return codes.some((code) => effective.permissions.includes(code));
}
