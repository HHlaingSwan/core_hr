-- name: GetOrgEmployeeSeatStatus :one
SELECT
    o.max_employees,
    COUNT(u.id) FILTER (WHERE u.active = true AND u.is_org_admin = false)::int AS active_employees
FROM organizations o
LEFT JOIN users u ON u.org_id = o.id
WHERE o.id = $1
GROUP BY o.id, o.max_employees
LIMIT 1;

-- name: ListOrgManagerGraph :many
SELECT id, name, manager_id, active
FROM users
WHERE org_id = $1;

-- name: ValidateOrgShift :one
SELECT id, name
FROM shifts
WHERE id = $1 AND org_id = $2
LIMIT 1;

-- name: ListOrgShiftsForLookup :many
SELECT id, name, is_default
FROM shifts
WHERE org_id = $1
ORDER BY is_default DESC, name ASC;

-- name: ListOrgLeavePoliciesSimple :many
SELECT leave_type, annual_entitlement::float8 AS annual_entitlement
FROM leave_policies
WHERE org_id = $1 AND is_active = true;

-- name: ListValidOrgRolesByIDs :many
SELECT id, name, rank_level
FROM roles
WHERE org_id = sqlc.arg(org_id)
  AND id = ANY(sqlc.arg(role_ids)::uuid[])
ORDER BY rank_level ASC;

-- name: ListPermissionsForRoleIDs :many
SELECT DISTINCT permission_code
FROM role_permissions
WHERE role_id = ANY(sqlc.arg(role_ids)::uuid[])
ORDER BY permission_code ASC;

-- name: ListAssignedRolesForUsers :many
SELECT
    ur.user_id,
    r.id AS role_id,
    r.name AS role_name,
    r.rank_level
FROM user_roles ur
INNER JOIN roles r ON r.id = ur.role_id
WHERE ur.user_id = ANY(sqlc.arg(user_ids)::uuid[])
ORDER BY r.rank_level ASC;

-- name: ListTodayAttendanceForUsers :many
SELECT
    user_id,
    status,
    approval_status,
    clock_in_time,
    clock_out_time
FROM attendance_records
WHERE org_id = sqlc.arg(org_id)
  AND date = sqlc.arg(today)::date
  AND user_id = ANY(sqlc.arg(user_ids)::uuid[]);

-- name: ListTodayApprovedLeavesForUsers :many
SELECT
    user_id,
    leave_type,
    end_date
FROM leave_requests
WHERE org_id = sqlc.arg(org_id)
  AND status = 'approved'
  AND start_date <= sqlc.arg(today)::date
  AND end_date >= sqlc.arg(today)::date
  AND user_id = ANY(sqlc.arg(user_ids)::uuid[]);

-- name: GetEmployeeByID :one
SELECT
    u.id,
    u.org_id,
    u.employee_code,
    u.name,
    u.email,
    u.phone,
    u.avatar_url,
    u.role,
    u.role_id,
    u.is_org_admin,
    u.department_id,
    u.department_name,
    u.branch_id,
    o.name AS branch_name,
    u.designation,
    u.org_rank,
    u.manager_id,
    u.manager_name,
    u.employment_type,
    u.employment_status,
    u.start_date,
    u.probation_end_date,
    u.date_of_birth,
    u.gender,
    u.marital_status,
    u.personal_email,
    u.current_address,
    u.emergency_contact_name,
    u.emergency_contact_relationship,
    u.emergency_contact_phone,
    u.nrc_number,
    u.ssb_number,
    u.bank_name,
    u.bank_account_holder_name,
    u.bank_account_number,
    COALESCE(u.base_salary, 0)::float8 AS base_salary,
    COALESCE(u.allowances, 0)::float8 AS allowances,
    u.allowance_breakdown,
    u.active,
    u.must_change_password,
    u.version,
    u.created_at
FROM users u
LEFT JOIN office_locations o ON u.branch_id = o.id
WHERE u.id = $1 AND u.org_id = $2
LIMIT 1;

-- name: InsertEmployee :one
INSERT INTO users (
    org_id,
    is_org_admin,
    branch_id,
    employee_code,
    name,
    email,
    password_hash,
    temp_password,
    phone,
    avatar_url,
    role,
    role_id,
    department_id,
    department_name,
    designation,
    org_rank,
    manager_id,
    manager_name,
    employment_type,
    employment_status,
    start_date,
    probation_end_date,
    date_of_birth,
    gender,
    marital_status,
    personal_email,
    current_address,
    emergency_contact_name,
    emergency_contact_relationship,
    emergency_contact_phone,
    nrc_number,
    ssb_number,
    bank_name,
    bank_account_holder_name,
    bank_account_number,
    base_salary,
    allowances,
    allowance_breakdown,
    active,
    must_change_password
) VALUES (
    $1, false, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
    $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28,
    $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, true
)
RETURNING id, employee_code, name, email, role, role_id, department_id, department_name, branch_id, designation, manager_id, manager_name, start_date, active, must_change_password, version, created_at;

-- name: InsertUserRole :exec
INSERT INTO user_roles (
    user_id,
    role_id
) VALUES (
    $1, $2
)
ON CONFLICT (user_id, role_id) DO NOTHING;

-- name: DeleteUserRoles :exec
DELETE FROM user_roles
WHERE user_id = $1;

-- name: InsertLeaveBalance :exec
INSERT INTO leave_balances (
    org_id,
    user_id,
    leave_type,
    year,
    allocated_days,
    used_days,
    pending_days,
    carried_over_days
) VALUES (
    $1, $2, $3, $4, $5, 0, 0, 0
);

-- name: InsertShiftAssignment :exec
INSERT INTO shift_assignments (
    user_id,
    shift_id,
    effective_from
) VALUES (
    $1, $2, $3
);

-- name: UpdateEmployeeProfile :one
UPDATE users
SET name = $3,
    email = $4,
    phone = $5,
    avatar_url = $6,
    department_id = $7,
    department_name = $8,
    branch_id = $9,
    designation = $10,
    org_rank = $11,
    manager_id = $12,
    manager_name = $13,
    employment_type = $14,
    start_date = $15,
    probation_end_date = $16,
    date_of_birth = $17,
    gender = $18,
    marital_status = $19,
    personal_email = $20,
    current_address = $21,
    emergency_contact_name = $22,
    emergency_contact_relationship = $23,
    emergency_contact_phone = $24,
    nrc_number = $25,
    ssb_number = $26,
    version = version + 1,
    updated_at = NOW()
WHERE id = $1
  AND org_id = $2
  AND (sqlc.narg(expected_version)::int IS NULL OR version = sqlc.narg(expected_version)::int)
RETURNING id, version;

-- name: SyncSubordinateManagerName :exec
UPDATE users
SET manager_name = $3,
    updated_at = NOW()
WHERE org_id = $1 AND manager_id = $2;

-- name: UpdateEmployeeCompensation :one
UPDATE users
SET base_salary = $3,
    allowances = $4,
    allowance_breakdown = $5,
    bank_name = $6,
    bank_account_holder_name = $7,
    bank_account_number = $8,
    version = version + 1,
    updated_at = NOW()
WHERE id = $1
  AND org_id = $2
  AND (sqlc.narg(expected_version)::int IS NULL OR version = sqlc.narg(expected_version)::int)
RETURNING
    id,
    COALESCE(base_salary, 0)::float8 AS base_salary,
    COALESCE(allowances, 0)::float8 AS allowances,
    allowance_breakdown,
    bank_name,
    bank_account_holder_name,
    bank_account_number,
    version;

-- name: UpdateEmployeeAccessRole :one
UPDATE users
SET role = $3,
    role_id = $4,
    permissions = NULL,
    version = version + 1,
    updated_at = NOW()
WHERE id = $1 AND org_id = $2
RETURNING id, role, role_id, version;

-- name: UpdateEmployeeStatus :one
UPDATE users
SET active = $3,
    employment_status = $4,
    version = version + 1,
    updated_at = NOW()
WHERE id = $1 AND org_id = $2
RETURNING id, active, employment_status, version;

-- name: ResetEmployeePasswordHash :exec
UPDATE users
SET password_hash = $3,
    temp_password = $4,
    must_change_password = true,
    updated_at = NOW()
WHERE id = $1 AND org_id = $2;

-- name: ListEmployeeLeaveBalances :many
SELECT
    id,
    leave_type,
    COALESCE(allocated_days, 0)::float8 AS allocated_days,
    COALESCE(used_days, 0)::float8 AS used_days,
    COALESCE(pending_days, 0)::float8 AS pending_days,
    COALESCE(carried_over_days, 0)::float8 AS carried_over_days
FROM leave_balances
WHERE user_id = $1 AND year = $2
ORDER BY leave_type ASC;

-- name: UpdateLeaveBalanceEntitlement :one
UPDATE leave_balances
SET allocated_days = sqlc.arg(allocated_days)::numeric,
    version = version + 1,
    updated_at = NOW()
WHERE id = sqlc.arg(id)
  AND used_days + pending_days <= sqlc.arg(allocated_days)::numeric + carried_over_days
RETURNING id;

-- name: ClearDeletedEmployeeReferences :exec
UPDATE users
SET manager_id = NULL,
    manager_name = NULL,
    updated_at = NOW()
WHERE manager_id = $1;

-- name: ClearDeletedEmployeeAttendanceRefs :exec
UPDATE attendance_records SET regularized_by = NULL WHERE regularized_by = $1;

-- name: ClearDeletedEmployeeOvertimeRefs :exec
UPDATE overtime_records SET approved_by = NULL WHERE approved_by = $1;

-- name: ClearDeletedEmployeeLeaveApproverRefs :exec
UPDATE leave_requests SET approver_id = NULL WHERE approver_id = $1;

-- name: ClearDeletedEmployeeLeaveHRVerifiedRefs :exec
UPDATE leave_requests SET hr_verified_by = NULL WHERE hr_verified_by = $1;

-- name: ClearDeletedEmployeeLeaveHROverrideRefs :exec
UPDATE leave_requests SET hr_override_by_id = NULL WHERE hr_override_by_id = $1;

-- name: ClearDeletedEmployeeLeaveAuditRefs :exec
UPDATE leave_audit_logs SET actor_id = NULL WHERE actor_id = $1;

-- name: ClearDeletedEmployeePerfReviewRefs :exec
UPDATE performance_reviews SET reviewer_id = NULL WHERE reviewer_id = $1;

-- name: ClearDeletedEmployeePayRunRefs :exec
UPDATE pay_runs SET approved_by = NULL WHERE approved_by = $1;

-- name: DeleteEmployeeByID :exec
DELETE FROM users
WHERE id = $1 AND org_id = $2;

-- name: ListExistingOrgIdentities :many
SELECT id, name, lower(email)::text AS lower_email, lower(employee_code)::text AS lower_code
FROM users
WHERE org_id = $1;

-- name: ListGlobalIdentityCollisions :many
SELECT lower(email)::text AS lower_email, lower(employee_code)::text AS lower_code
FROM users
WHERE lower(email) = ANY(sqlc.arg(emails)::text[])
   OR lower(employee_code) = ANY(sqlc.arg(codes)::text[]);
