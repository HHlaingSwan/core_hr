-- name: GetOrgAttendanceSettings :one
SELECT gps_check, wifi_ip_check
FROM organizations
WHERE id = $1
LIMIT 1;

-- name: UpdateOrgAttendanceSettings :one
UPDATE organizations
SET gps_check = COALESCE(sqlc.narg(gps_check)::boolean, gps_check),
    wifi_ip_check = COALESCE(sqlc.narg(wifi_ip_check)::boolean, wifi_ip_check),
    updated_at = NOW()
WHERE id = $1
RETURNING gps_check, wifi_ip_check;

-- name: ListOrgTreeMembers :many
SELECT
    u.id,
    u.employee_code,
    u.name,
    u.email,
    u.avatar_url,
    u.role,
    u.role_id,
    u.is_org_admin,
    u.branch_id,
    u.department_id,
    u.department_name,
    u.designation,
    u.org_rank,
    u.manager_id,
    u.manager_name,
    u.active
FROM users u
WHERE u.org_id = $1
  AND u.active = true
  AND u.is_org_admin = false
  AND lower(u.role) <> 'org_admin'
ORDER BY u.employee_code ASC;

-- name: ListBranchesByOrg :many
SELECT
    id,
    org_id,
    name,
    code,
    latitude::float8 AS latitude,
    longitude::float8 AS longitude,
    radius_meters,
    address,
    allowed_ips,
    is_active,
    created_at
FROM office_locations
WHERE org_id = sqlc.arg(org_id)
  AND (sqlc.arg(include_inactive)::boolean OR is_active = true)
ORDER BY created_at ASC, name ASC;

-- name: GetBranchByID :one
SELECT
    id,
    org_id,
    name,
    code,
    latitude::float8 AS latitude,
    longitude::float8 AS longitude,
    radius_meters,
    address,
    allowed_ips,
    is_active,
    created_at
FROM office_locations
WHERE id = $1 AND org_id = $2
LIMIT 1;

-- name: InsertBranch :one
INSERT INTO office_locations (
    org_id,
    name,
    code,
    latitude,
    longitude,
    radius_meters,
    address,
    allowed_ips,
    is_active
) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, true
)
RETURNING
    id,
    org_id,
    name,
    code,
    latitude::float8 AS latitude,
    longitude::float8 AS longitude,
    radius_meters,
    address,
    allowed_ips,
    is_active,
    created_at;

-- name: UpdateBranch :one
UPDATE office_locations
SET name = $3,
    code = $4,
    latitude = $5,
    longitude = $6,
    radius_meters = $7,
    address = $8,
    allowed_ips = $9,
    is_active = $10
WHERE id = $1 AND org_id = $2
RETURNING
    id,
    org_id,
    name,
    code,
    latitude::float8 AS latitude,
    longitude::float8 AS longitude,
    radius_meters,
    address,
    allowed_ips,
    is_active,
    created_at;

-- name: DeactivateBranch :one
UPDATE office_locations
SET is_active = false
WHERE id = $1 AND org_id = $2
RETURNING id;

-- name: ListDepartmentsByOrg :many
SELECT
    d.id,
    d.name,
    d.code,
    d.branch_id,
    o.name AS branch_name,
    d.parent_department_id,
    d.lead_id,
    d.created_at
FROM departments d
LEFT JOIN office_locations o ON d.branch_id = o.id
WHERE d.org_id = $1
ORDER BY d.name ASC;

-- name: GetDepartmentByID :one
SELECT
    d.id,
    d.org_id,
    d.name,
    d.code,
    d.branch_id,
    o.name AS branch_name,
    d.parent_department_id,
    d.lead_id,
    d.created_at
FROM departments d
LEFT JOIN office_locations o ON d.branch_id = o.id
WHERE d.id = $1 AND d.org_id = $2
LIMIT 1;

-- name: CheckDuplicateDepartment :one
SELECT EXISTS (
    SELECT 1
    FROM departments
    WHERE org_id = sqlc.arg(org_id)
      AND branch_id = sqlc.arg(branch_id)
      AND lower(name) = lower(sqlc.arg(name)::text)
      AND (sqlc.narg(exclude_id)::uuid IS NULL OR id <> sqlc.narg(exclude_id)::uuid)
) AS exists;

-- name: InsertDepartment :one
INSERT INTO departments (
    org_id,
    branch_id,
    name,
    code
) VALUES (
    $1, $2, $3, $4
)
RETURNING id, name, code, branch_id, parent_department_id, lead_id, created_at;

-- name: UpdateDepartment :one
UPDATE departments
SET name = $3,
    code = $4,
    branch_id = $5
WHERE id = $1 AND org_id = $2
RETURNING id, name, code, branch_id, parent_department_id, lead_id, created_at;

-- name: SyncUsersDepartmentName :exec
UPDATE users
SET department_name = $3,
    updated_at = NOW()
WHERE org_id = $1 AND department_id = $2;

-- name: ClearUsersDepartmentBeforeDelete :exec
UPDATE users
SET department_id = NULL,
    department_name = NULL,
    updated_at = NOW()
WHERE org_id = $1 AND department_id = $2;

-- name: DeleteDepartmentByID :one
DELETE FROM departments
WHERE id = $1 AND org_id = $2
RETURNING id;
