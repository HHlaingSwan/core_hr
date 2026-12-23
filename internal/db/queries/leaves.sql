-- name: CountMyLeaveRequests :one
SELECT COUNT(*)::int AS total
FROM leave_requests
WHERE user_id = $1;

-- name: ListMyLeaveRequests :many
SELECT
    lr.id,
    lr.org_id,
    lr.code,
    lr.version,
    lr.user_id,
    u.name AS employee_name,
    u.employee_code,
    u.department_name,
    u.avatar_url,
    lr.leave_type,
    lr.start_date,
    lr.end_date,
    COALESCE(lr.days_count, 0)::float8 AS days_count,
    lr.is_half_day,
    lr.half_day_period,
    lr.reason,
    lr.status,
    lr.approver_id,
    lr.manager_comment,
    lr.hr_override_by_id,
    lr.hr_override_reason,
    lr.attachment_url,
    lr.applied_on,
    lr.updated_at
FROM leave_requests lr
INNER JOIN users u ON u.id = lr.user_id
WHERE lr.user_id = $1
ORDER BY lr.applied_on DESC
LIMIT $2 OFFSET $3;

-- name: GetLeaveRequestDetailByID :one
SELECT
    lr.id,
    lr.org_id,
    lr.code,
    lr.version,
    lr.user_id,
    u.name AS employee_name,
    u.employee_code,
    u.department_name,
    u.avatar_url,
    u.manager_id,
    lr.leave_type,
    lr.start_date,
    lr.end_date,
    COALESCE(lr.days_count, 0)::float8 AS days_count,
    lr.is_half_day,
    lr.half_day_period,
    lr.reason,
    lr.status,
    lr.approver_id,
    mgr.name AS approver_name,
    lr.manager_comment,
    lr.hr_override_by_id,
    lr.hr_override_reason,
    lr.attachment_url,
    lr.applied_on,
    lr.updated_at
FROM leave_requests lr
INNER JOIN users u ON u.id = lr.user_id
LEFT JOIN users mgr ON mgr.id = lr.approver_id
WHERE lr.id = $1 AND lr.org_id = $2
LIMIT 1;

-- name: ListLeaveRequestAuditTrail :many
SELECT
    lal.id,
    lal.action,
    lal.from_status,
    lal.to_status,
    lal.comment,
    lal.actor_id,
    u.name AS actor_name,
    u.role AS actor_role,
    lal.created_at
FROM leave_audit_logs lal
LEFT JOIN users u ON u.id = lal.actor_id
WHERE lal.request_id = $1
ORDER BY lal.created_at ASC;

-- name: GetUserLeaveRoutingContext :one
SELECT id, org_id, name, employee_code, branch_id, manager_id
FROM users
WHERE id = $1
LIMIT 1;

-- name: ListOrgHolidaysForRange :many
SELECT date, branch_id
FROM public_holidays
WHERE org_id = $1
  AND date >= sqlc.arg(start_date)::date
  AND date <= sqlc.arg(end_date)::date;

-- name: ListOverlappingLeaveRequests :many
SELECT
    id,
    code,
    leave_type,
    start_date,
    end_date,
    is_half_day,
    half_day_period
FROM leave_requests
WHERE user_id = $1
  AND status NOT IN ('draft', 'rejected', 'cancelled')
  AND start_date <= sqlc.arg(end_date)::date
  AND end_date >= sqlc.arg(start_date)::date;

-- name: LockUserLeaveBalanceByAliases :one
SELECT
    id,
    leave_type,
    COALESCE(allocated_days, 0)::float8 AS allocated_days,
    COALESCE(used_days, 0)::float8 AS used_days,
    COALESCE(pending_days, 0)::float8 AS pending_days,
    COALESCE(carried_over_days, 0)::float8 AS carried_over_days
FROM leave_balances
WHERE user_id = sqlc.arg(user_id)
  AND year = sqlc.arg(year)
  AND lower(leave_type) = ANY(sqlc.arg(aliases)::text[])
LIMIT 1
FOR UPDATE;

-- name: ReserveLeaveBalancePendingDays :one
UPDATE leave_balances
SET pending_days = pending_days + sqlc.arg(days)::numeric,
    version = version + 1,
    updated_at = NOW()
WHERE id = sqlc.arg(id)
  AND (allocated_days + carried_over_days - used_days - pending_days) >= sqlc.arg(days)::numeric
RETURNING id;

-- name: InsertLeaveRequest :one
INSERT INTO leave_requests (
    org_id,
    code,
    user_id,
    leave_type,
    start_date,
    end_date,
    is_half_day,
    half_day_period,
    days_count,
    reason,
    status,
    approver_id,
    attachment_url
) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending_manager', $11, $12
)
RETURNING id, code, version, leave_type, start_date, end_date, is_half_day, half_day_period, COALESCE(days_count, 0)::float8 AS days_count, reason, status, approver_id, attachment_url, applied_on;

-- name: InsertLeaveAuditLog :exec
INSERT INTO leave_audit_logs (
    org_id,
    request_id,
    actor_id,
    action,
    from_status,
    to_status,
    comment
) VALUES (
    $1, $2, $3, $4, $5, $6, $7
);

-- name: GetLeaveRequestForReview :one
SELECT
    lr.id,
    lr.org_id,
    lr.code,
    lr.user_id,
    u.name AS employee_name,
    u.employee_code,
    lr.leave_type,
    lr.start_date,
    lr.end_date,
    COALESCE(lr.days_count, 0)::float8 AS days_count,
    lr.status,
    lr.approver_id,
    lr.version
FROM leave_requests lr
INNER JOIN users u ON u.id = lr.user_id
WHERE lr.id = $1 AND lr.org_id = $2
FOR UPDATE OF lr;

-- name: UpdateLeaveRequestDecision :one
UPDATE leave_requests
SET status = sqlc.arg(next_status),
    version = version + 1,
    manager_comment = sqlc.narg(manager_comment),
    hr_override_by_id = sqlc.narg(hr_override_by_id),
    hr_override_reason = sqlc.narg(hr_override_reason),
    updated_at = NOW()
WHERE id = sqlc.arg(id)
  AND org_id = sqlc.arg(org_id)
  AND (sqlc.narg(expected_version)::int IS NULL OR version = sqlc.narg(expected_version)::int)
RETURNING id, code, version, status, manager_comment, hr_override_reason;

-- name: SettleLeaveBalanceAfterReview :exec
UPDATE leave_balances
SET pending_days = GREATEST(0, pending_days - sqlc.arg(days)::numeric),
    used_days = CASE
        WHEN sqlc.arg(approved)::boolean THEN used_days + sqlc.arg(days)::numeric
        ELSE used_days
    END,
    version = version + 1,
    updated_at = NOW()
WHERE id = sqlc.arg(id);

-- name: ListOrgLeavePolicies :many
SELECT
    id,
    org_id,
    leave_type,
    COALESCE(annual_entitlement, 0)::float8 AS annual_entitlement,
    allow_half_day,
    medical_cert_threshold_days,
    is_active,
    updated_at
FROM leave_policies
WHERE org_id = $1
ORDER BY leave_type ASC;

-- name: UpsertOrgLeavePolicy :one
INSERT INTO leave_policies (
    org_id,
    leave_type,
    annual_entitlement,
    allow_half_day,
    medical_cert_threshold_days,
    is_active,
    updated_at
) VALUES (
    $1, $2, $3, $4, $5, $6, NOW()
)
ON CONFLICT (org_id, leave_type) DO UPDATE
SET annual_entitlement = EXCLUDED.annual_entitlement,
    allow_half_day = EXCLUDED.allow_half_day,
    medical_cert_threshold_days = EXCLUDED.medical_cert_threshold_days,
    is_active = EXCLUDED.is_active,
    updated_at = NOW()
RETURNING
    id,
    org_id,
    leave_type,
    COALESCE(annual_entitlement, 0)::float8 AS annual_entitlement,
    allow_half_day,
    medical_cert_threshold_days,
    is_active,
    updated_at;

-- name: ListOrgHolidays :many
SELECT
    ph.id,
    ph.name,
    ph.date,
    ph.year,
    ph.branch_id,
    o.name AS branch_name,
    ph.is_substitute
FROM public_holidays ph
LEFT JOIN office_locations o ON ph.branch_id = o.id
WHERE ph.org_id = sqlc.arg(org_id)
  AND (sqlc.narg(year)::int IS NULL OR ph.year = sqlc.narg(year)::int)
  AND (sqlc.narg(branch_id)::uuid IS NULL OR ph.branch_id IS NULL OR ph.branch_id = sqlc.narg(branch_id)::uuid)
ORDER BY ph.date ASC;

-- name: InsertPublicHoliday :one
INSERT INTO public_holidays (
    org_id,
    branch_id,
    name,
    date,
    year,
    is_substitute
) VALUES (
    $1, $2, $3, $4, $5, $6
)
RETURNING id, org_id, branch_id, name, date, year, is_substitute, created_at;

-- name: DeletePublicHoliday :one
DELETE FROM public_holidays
WHERE id = $1 AND org_id = $2
RETURNING id;
