-- name: CheckUserEmailExists :one
SELECT EXISTS (
    SELECT 1 FROM users WHERE lower(email) = lower(sqlc.arg(email)::text)
) AS exists;

-- name: CheckOrgCodeExists :one
SELECT EXISTS (
    SELECT 1 FROM organizations WHERE upper(code) = upper(sqlc.arg(code)::text)
) AS exists;

-- name: CreateOrganization :one
INSERT INTO organizations (
    name,
    code,
    currency,
    tax_id,
    phone,
    address
) VALUES (
    $1, $2, $3, $4, $5, $6
)
RETURNING id, name, code, currency, status, plan, max_employees, created_at;

-- name: CreateDepartment :one
INSERT INTO departments (
    org_id,
    branch_id,
    name,
    code
) VALUES (
    $1, $2, $3, $4
)
RETURNING id, org_id, branch_id, name, code, created_at;

-- name: CreateOfficeBranch :one
INSERT INTO office_locations (
    org_id,
    name,
    code,
    latitude,
    longitude,
    radius_meters,
    address,
    is_active
) VALUES (
    $1, $2, $3, $4, $5, $6, $7, true
)
RETURNING id, org_id, name, code, radius_meters, address, is_active, created_at;

-- name: CreateAdminUser :one
INSERT INTO users (
    org_id,
    is_org_admin,
    branch_id,
    employee_code,
    name,
    email,
    password_hash,
    phone,
    role,
    department_id,
    department_name,
    designation,
    employment_type,
    start_date
) VALUES (
    $1, true, $2, $3, $4, $5, $6, $7, 'org_admin', $8, $9, $10, 'Full-time', $11
)
RETURNING id, org_id, is_org_admin, branch_id, employee_code, name, email, phone, role, department_id, department_name, designation, start_date, must_change_password;

-- name: GetUserByEmailForLogin :one
SELECT
    u.id,
    u.org_id,
    u.is_org_admin,
    u.branch_id,
    o.name AS branch_name,
    u.employee_code,
    u.name,
    u.email,
    u.password_hash,
    u.phone,
    u.avatar_url,
    u.role,
    u.role_id,
    u.department_id,
    u.department_name,
    u.designation,
    u.manager_id,
    u.manager_name,
    u.start_date,
    u.gender,
    u.nrc_number,
    u.ssb_number,
    u.active,
    u.must_change_password
FROM users u
LEFT JOIN office_locations o
    ON u.branch_id = o.id AND u.org_id = o.org_id
WHERE lower(u.email) = lower($1)
LIMIT 1;

-- name: GetUserSessionByID :one
SELECT
    u.id,
    u.org_id,
    u.is_org_admin,
    u.branch_id,
    o.name AS branch_name,
    u.employee_code,
    u.name,
    u.email,
    u.avatar_url,
    u.role,
    u.role_id,
    u.department_id,
    u.department_name,
    u.designation,
    u.must_change_password,
    u.gender,
    u.active
FROM users u
LEFT JOIN office_locations o
    ON u.branch_id = o.id AND u.org_id = o.org_id
WHERE u.id = $1
LIMIT 1;

-- name: GetUserFullProfileByID :one
SELECT
    u.id,
    u.org_id,
    u.is_org_admin,
    u.branch_id,
    o.name AS branch_name,
    u.employee_code,
    u.name,
    u.email,
    u.phone,
    u.avatar_url,
    u.role,
    u.role_id,
    u.department_id,
    u.department_name,
    u.designation,
    u.employment_type,
    u.employment_status,
    u.start_date,
    u.probation_end_date,
    u.manager_id,
    u.manager_name,
    u.nrc_number,
    u.ssb_number,
    u.date_of_birth,
    u.gender,
    u.marital_status,
    u.personal_email,
    u.current_address,
    u.emergency_contact_name,
    u.emergency_contact_relationship,
    u.emergency_contact_phone,
    u.bank_name,
    u.bank_account_holder_name,
    u.bank_account_number,
    COALESCE(u.base_salary, 0)::float8 AS base_salary,
    COALESCE(u.allowances, 0)::float8 AS allowances,
    u.allowance_breakdown,
    u.must_change_password,
    u.active
FROM users u
LEFT JOIN office_locations o
    ON u.branch_id = o.id AND u.org_id = o.org_id
WHERE u.id = $1
LIMIT 1;

-- name: GetUserEffectivePermissions :one
SELECT
    u.role,
    u.role_id,
    u.is_org_admin,
    u.active,
    COALESCE(
        array_agg(DISTINCT r.id::text) FILTER (WHERE r.id IS NOT NULL),
        '{}'::text[]
    )::text[] AS role_ids,
    COALESCE(bool_or(r.is_system_default = false), false)::boolean AS has_custom_role,
    COALESCE(
        array_agg(DISTINCT rp.permission_code) FILTER (WHERE rp.permission_code IS NOT NULL),
        '{}'::text[]
    )::text[] AS permissions
FROM users u
LEFT JOIN user_roles ur ON ur.user_id = u.id
LEFT JOIN roles r ON r.id = ur.role_id OR (ur.role_id IS NULL AND r.id = u.role_id)
LEFT JOIN role_permissions rp ON rp.role_id = r.id
WHERE u.id = $1
GROUP BY u.id, u.role, u.role_id, u.is_org_admin, u.active
LIMIT 1;

-- name: CreateRefreshToken :one
INSERT INTO refresh_tokens (
    user_id,
    token_hash,
    expires_at
) VALUES (
    $1, $2, $3
)
RETURNING id, user_id, expires_at, is_revoked, created_at;

-- name: GetRefreshTokenByHashForUpdate :one
SELECT
    rt.id,
    rt.user_id,
    rt.token_hash,
    rt.expires_at,
    rt.is_revoked,
    u.email,
    u.name,
    u.role,
    u.org_id,
    u.branch_id,
    u.is_org_admin,
    u.active
FROM refresh_tokens rt
INNER JOIN users u ON u.id = rt.user_id
WHERE rt.token_hash = $1
FOR UPDATE OF rt;

-- name: RotateRefreshToken :exec
UPDATE refresh_tokens
SET token_hash = $2,
    expires_at = $3
WHERE id = $1 AND is_revoked = false;

-- name: RevokeRefreshTokenByHash :exec
UPDATE refresh_tokens
SET is_revoked = true
WHERE token_hash = $1 AND is_revoked = false;

-- name: RevokeAllUserRefreshTokens :exec
UPDATE refresh_tokens
SET is_revoked = true
WHERE user_id = $1 AND is_revoked = false;

-- name: GetUserPasswordByID :one
SELECT id, password_hash, must_change_password, active
FROM users
WHERE id = $1
LIMIT 1;

-- name: UpdateUserPassword :one
UPDATE users
SET password_hash = $2,
    must_change_password = false,
    temp_password = NULL,
    updated_at = NOW()
WHERE id = $1
RETURNING id;

-- name: UpdateSelfProfile :one
UPDATE users
SET phone = CASE WHEN sqlc.arg(set_phone)::boolean THEN sqlc.narg(phone) ELSE phone END,
    current_address = CASE WHEN sqlc.arg(set_address)::boolean THEN sqlc.narg(current_address) ELSE current_address END,
    avatar_url = CASE WHEN sqlc.arg(set_avatar)::boolean THEN sqlc.narg(avatar_url) ELSE avatar_url END,
    updated_at = NOW()
WHERE id = $1
RETURNING id, phone, current_address, avatar_url;
