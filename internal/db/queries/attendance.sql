-- name: GetTodayAttendanceByUser :one
SELECT
    id,
    org_id,
    user_id,
    branch_id,
    date,
    status,
    clock_in_time,
    clock_out_time,
    COALESCE(work_minutes, 0)::int AS work_minutes,
    COALESCE(late_minutes, 0)::int AS late_minutes,
    COALESCE(undertime_minutes, 0)::int AS undertime_minutes,
    COALESCE(latitude, 0)::float8 AS latitude,
    COALESCE(longitude, 0)::float8 AS longitude,
    location_name,
    source,
    approval_status,
    is_regularized,
    regularize_reason,
    note
FROM attendance_records
WHERE user_id = $1 AND date = sqlc.arg(date)::date
LIMIT 1;

-- name: GetUserMonthAttendanceStats :one
SELECT
    COUNT(*) FILTER (WHERE status IN ('present', 'remote'))::int AS present_count,
    COUNT(*) FILTER (WHERE status = 'remote')::int AS remote_count,
    COUNT(*) FILTER (WHERE status IN ('late', 'half_day'))::int AS late_count,
    COUNT(*) FILTER (WHERE status = 'on_leave')::int AS on_leave_count,
    COUNT(*) FILTER (WHERE status = 'absent')::int AS absent_count,
    COALESCE(SUM(work_minutes), 0)::int AS total_minutes
FROM attendance_records
WHERE user_id = $1
  AND date >= sqlc.arg(start_date)::date
  AND date <= sqlc.arg(end_date)::date;

-- name: GetAssignedShiftForUserDate :one
SELECT
    s.id,
    s.name,
    s.start_time,
    s.end_time,
    s.grace_period_minutes,
    s.half_day_threshold_minutes,
    s.working_days,
    s.break_minutes,
    s.is_default
FROM shift_assignments sa
INNER JOIN shifts s ON s.id = sa.shift_id
WHERE sa.user_id = $1
  AND s.org_id = $2
  AND sa.effective_from <= sqlc.arg(target_date)::date
  AND (sa.effective_to IS NULL OR sa.effective_to >= sqlc.arg(target_date)::date)
ORDER BY sa.effective_from DESC
LIMIT 1;

-- name: GetDefaultOrgShift :one
SELECT
    id,
    name,
    start_time,
    end_time,
    grace_period_minutes,
    half_day_threshold_minutes,
    working_days,
    break_minutes,
    is_default
FROM shifts
WHERE org_id = $1 AND is_default = true
LIMIT 1;

-- name: ListOrgShifts :many
SELECT
    id,
    org_id,
    name,
    start_time,
    end_time,
    grace_period_minutes,
    half_day_threshold_minutes,
    working_days,
    break_minutes,
    is_default
FROM shifts
WHERE org_id = $1
ORDER BY is_default DESC, name ASC;

-- name: GetOrgShiftByID :one
SELECT
    id,
    org_id,
    name,
    start_time,
    end_time,
    grace_period_minutes,
    half_day_threshold_minutes,
    working_days,
    break_minutes,
    is_default
FROM shifts
WHERE id = $1 AND org_id = $2
LIMIT 1;

-- name: ClearOrgDefaultShifts :exec
UPDATE shifts
SET is_default = false
WHERE org_id = $1 AND is_default = true;

-- name: InsertOrgShift :one
INSERT INTO shifts (
    org_id,
    name,
    start_time,
    end_time,
    grace_period_minutes,
    half_day_threshold_minutes,
    working_days,
    break_minutes,
    is_default
) VALUES (
    $1, $2, $3::time, $4::time, $5, $6, $7, $8, $9
)
RETURNING id, org_id, name, start_time, end_time, grace_period_minutes, half_day_threshold_minutes, working_days, break_minutes, is_default;

-- name: UpdateOrgShift :one
UPDATE shifts
SET name = $3,
    start_time = $4::time,
    end_time = $5::time,
    grace_period_minutes = $6,
    half_day_threshold_minutes = $7,
    working_days = $8,
    break_minutes = $9,
    is_default = $10
WHERE id = $1 AND org_id = $2
RETURNING id, org_id, name, start_time, end_time, grace_period_minutes, half_day_threshold_minutes, working_days, break_minutes, is_default;

-- name: DeleteOrgShift :exec
DELETE FROM shifts
WHERE id = $1 AND org_id = $2;

-- name: InsertAttendancePunch :one
INSERT INTO attendance_punches (
    org_id,
    user_id,
    punch_type,
    punch_time,
    latitude,
    longitude,
    accuracy,
    distance_meters,
    branch_id,
    is_outside_geofence,
    is_mock_location,
    device_id,
    address,
    note
) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
)
RETURNING id, punch_type, punch_time;

-- name: InsertAttendanceAuditLog :exec
INSERT INTO attendance_audit_logs (
    org_id,
    actor_id,
    target_user_id,
    action,
    severity,
    comment,
    metadata
) VALUES (
    $1, $2, $3, $4, $5, $6, $7
);

-- name: UpsertCheckInRecord :one
INSERT INTO attendance_records (
    org_id,
    user_id,
    branch_id,
    date,
    clock_in_time,
    status,
    approval_status,
    late_minutes,
    work_minutes,
    latitude,
    longitude,
    accuracy,
    device_id,
    ip_address,
    location_name,
    source,
    note
) VALUES (
    $1, $2, $3, $4::date, $5::time, $6, $7, $8, 0, $9, $10, $11, $12, $13, $14, $15, $16
)
ON CONFLICT (user_id, date) DO UPDATE
SET branch_id = EXCLUDED.branch_id,
    clock_in_time = EXCLUDED.clock_in_time,
    status = EXCLUDED.status,
    approval_status = EXCLUDED.approval_status,
    late_minutes = EXCLUDED.late_minutes,
    latitude = EXCLUDED.latitude,
    longitude = EXCLUDED.longitude,
    accuracy = EXCLUDED.accuracy,
    device_id = EXCLUDED.device_id,
    ip_address = EXCLUDED.ip_address,
    location_name = EXCLUDED.location_name,
    source = EXCLUDED.source,
    note = EXCLUDED.note,
    updated_at = NOW()
RETURNING
    id,
    date,
    status,
    approval_status,
    clock_in_time,
    clock_out_time,
    COALESCE(work_minutes, 0)::int AS work_minutes,
    COALESCE(late_minutes, 0)::int AS late_minutes,
    location_name,
    note;

-- name: UpdateCheckOutRecord :one
UPDATE attendance_records
SET clock_out_time = sqlc.arg(clock_out_time)::time,
    work_minutes = $2,
    undertime_minutes = $3,
    note = COALESCE(sqlc.narg(note), note),
    updated_at = NOW()
WHERE id = $1
RETURNING
    id,
    date,
    status,
    approval_status,
    clock_in_time,
    clock_out_time,
    COALESCE(work_minutes, 0)::int AS work_minutes,
    COALESCE(late_minutes, 0)::int AS late_minutes,
    location_name,
    note;

-- name: ListUserAttendanceRange :many
SELECT
    id,
    user_id,
    date,
    status,
    approval_status,
    clock_in_time,
    clock_out_time,
    COALESCE(work_minutes, 0)::int AS work_minutes,
    COALESCE(late_minutes, 0)::int AS late_minutes,
    COALESCE(undertime_minutes, 0)::int AS undertime_minutes,
    location_name,
    source,
    is_regularized,
    regularize_reason,
    note
FROM attendance_records
WHERE user_id = $1
  AND date >= sqlc.arg(start_date)::date
  AND date <= sqlc.arg(end_date)::date
ORDER BY date DESC;

-- name: DeleteAttendanceRecordByUserDate :one
DELETE FROM attendance_records
WHERE user_id = $1 AND date = sqlc.arg(date)::date
RETURNING id;

-- name: GetPendingRegularizationForDate :one
SELECT id
FROM attendance_regularizations
WHERE user_id = $1
  AND date = sqlc.arg(date)::date
  AND status = 'pending'
LIMIT 1;

-- name: InsertRegularizationRequest :one
INSERT INTO attendance_regularizations (
    org_id,
    user_id,
    attendance_record_id,
    date,
    requested_clock_in,
    requested_clock_out,
    reason,
    status
) VALUES (
    $1, $2, $3, $4::date, $5, $6, $7, 'pending'
)
RETURNING id, org_id, user_id, attendance_record_id, date, requested_clock_in, requested_clock_out, reason, status, created_at;

-- name: ListMyRegularizationRequests :many
SELECT
    id,
    org_id,
    user_id,
    attendance_record_id,
    date,
    requested_clock_in,
    requested_clock_out,
    reason,
    status,
    approver_comment,
    created_at
FROM attendance_regularizations
WHERE user_id = $1
ORDER BY created_at DESC
LIMIT 60;

-- name: GetRegularizationForReview :one
SELECT
    reg.id,
    reg.org_id,
    reg.user_id,
    reg.attendance_record_id,
    reg.date,
    reg.requested_clock_in,
    reg.requested_clock_out,
    reg.reason,
    reg.status,
    u.name AS employee_name,
    u.manager_id
FROM attendance_regularizations reg
INNER JOIN users u ON u.id = reg.user_id
WHERE reg.id = $1 AND reg.org_id = $2
FOR UPDATE OF reg;

-- name: UpdateRegularizationDecision :one
UPDATE attendance_regularizations
SET status = $2,
    approver_id = $3,
    approver_comment = $4,
    reviewed_at = NOW(),
    updated_at = NOW()
WHERE id = $1
RETURNING id, status, approver_comment, reviewed_at;

-- name: GetOutsiteRecordForReview :one
SELECT
    ar.id,
    ar.org_id,
    ar.user_id,
    ar.date,
    ar.status,
    ar.approval_status,
    u.name AS employee_name,
    u.manager_id
FROM attendance_records ar
INNER JOIN users u ON u.id = ar.user_id
WHERE ar.id = $1 AND ar.org_id = $2
FOR UPDATE OF ar;

-- name: UpdateOutsiteDecision :one
UPDATE attendance_records
SET approval_status = $2,
    approved_by = $3,
    approved_at = NOW(),
    approval_comment = $4,
    updated_at = NOW()
WHERE id = $1
RETURNING id, date, status, approval_status, approval_comment;
