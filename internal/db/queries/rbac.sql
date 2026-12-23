-- name: UpsertSystemPermission :exec
INSERT INTO permissions (
    code,
    name,
    description,
    module
) VALUES (
    $1, $2, $3, $4
)
ON CONFLICT (code) DO NOTHING;

-- name: ListAllPermissions :many
SELECT id, code, name, description, module, created_at
FROM permissions
ORDER BY module ASC, code ASC;

-- name: GetPermissionByCode :one
SELECT id, code, name, description, module, created_at
FROM permissions
WHERE code = $1
LIMIT 1;

-- name: CreateCustomPermission :one
INSERT INTO permissions (
    code,
    name,
    description,
    module
) VALUES (
    $1, $2, $3, $4
)
RETURNING id, code, name, description, module, created_at;

-- name: DeleteRolePermissionsByCode :exec
DELETE FROM role_permissions
WHERE permission_code = $1;

-- name: StripPermissionFromUsers :exec
UPDATE users
SET permissions = array_remove(permissions, sqlc.arg(code)::text)
WHERE sqlc.arg(code)::text = ANY(permissions);

-- name: StripPermissionFromAccessRules :exec
UPDATE module_access_rules
SET required_permissions = array_remove(required_permissions, sqlc.arg(code)::text)
WHERE sqlc.arg(code)::text = ANY(required_permissions);

-- name: DeletePermissionByCode :exec
DELETE FROM permissions
WHERE code = $1;

-- name: ListModuleAccessRulesForOrg :many
SELECT
    id,
    org_id,
    module_key,
    mode,
    required_permissions,
    match_mode,
    fallback_roles,
    updated_at
FROM module_access_rules
WHERE org_id IS NULL
   OR (sqlc.narg(org_id)::uuid IS NOT NULL AND org_id = sqlc.narg(org_id)::uuid);

-- name: GetOrgModuleAccessRule :one
SELECT id, org_id, module_key, mode, required_permissions, match_mode, fallback_roles
FROM module_access_rules
WHERE org_id = $1 AND module_key = $2
LIMIT 1;

-- name: UpdateOrgModuleAccessRule :exec
UPDATE module_access_rules
SET mode = $2,
    required_permissions = $3,
    match_mode = $4,
    updated_at = NOW()
WHERE id = $1;

-- name: InsertOrgModuleAccessRule :exec
INSERT INTO module_access_rules (
    org_id,
    module_key,
    mode,
    required_permissions,
    match_mode,
    fallback_roles
) VALUES (
    $1, $2, $3, $4, $5, $6
);

-- name: ResetOrgModuleAccessRules :exec
DELETE FROM module_access_rules
WHERE org_id = $1;

-- name: ListOrgRoles :many
SELECT id, org_id, name, description, rank_level, is_system_default, created_at, updated_at
FROM roles
WHERE org_id = $1
ORDER BY rank_level ASC, name ASC;

-- name: GetOrgRoleByID :one
SELECT id, org_id, name, description, rank_level, is_system_default, created_at, updated_at
FROM roles
WHERE id = $1 AND org_id = $2
LIMIT 1;

-- name: ListOrgRoleUserCounts :many
SELECT
    ur.role_id,
    COUNT(DISTINCT ur.user_id)::int AS user_count
FROM user_roles ur
INNER JOIN users u ON u.id = ur.user_id
WHERE u.org_id = $1
GROUP BY ur.role_id;

-- name: ListOrgRolePermissions :many
SELECT
    rp.role_id,
    rp.permission_code
FROM role_permissions rp
INNER JOIN roles r ON r.id = rp.role_id
WHERE r.org_id = $1;

-- name: ListOrgUserRoleAssignments :many
SELECT
    ur.user_id,
    r.id AS role_id,
    r.name AS role_name,
    r.rank_level
FROM user_roles ur
INNER JOIN roles r ON r.id = ur.role_id
WHERE r.org_id = $1;

-- name: GetMaxOrgRoleRank :one
SELECT COALESCE(MAX(rank_level), 0)::int AS max_rank
FROM roles
WHERE org_id = $1;

-- name: InsertOrgRole :one
INSERT INTO roles (
    org_id,
    name,
    description,
    rank_level,
    is_system_default
) VALUES (
    $1, $2, $3, $4, false
)
RETURNING id, org_id, name, description, rank_level, is_system_default, created_at, updated_at;

-- name: InsertRolePermission :exec
INSERT INTO role_permissions (
    role_id,
    permission_code
) VALUES (
    $1, $2
)
ON CONFLICT (role_id, permission_code) DO NOTHING;

-- name: UpdateOrgRole :one
UPDATE roles
SET name = $3,
    description = $4,
    rank_level = $5,
    updated_at = NOW()
WHERE id = $1 AND org_id = $2
RETURNING id, org_id, name, description, rank_level, is_system_default, created_at, updated_at;

-- name: DeleteRolePermissionsByRoleID :exec
DELETE FROM role_permissions
WHERE role_id = $1;

-- name: ListRolePermissionCodes :many
SELECT permission_code
FROM role_permissions
WHERE role_id = $1
ORDER BY permission_code ASC;

-- name: ClearUsersPrimaryRoleID :exec
UPDATE users
SET role_id = NULL,
    updated_at = NOW()
WHERE role_id = $1;

-- name: DeleteOrgRole :exec
DELETE FROM roles
WHERE id = $1 AND org_id = $2;
