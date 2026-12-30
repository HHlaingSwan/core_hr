package leaves

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/errgroup"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/modules/auth"
	"github.com/HHlaingSwan/core_hr/internal/platform/cache"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

var canonicalLeaveTypes = map[string]string{
	"earned":        "Annual",
	"annual":        "Annual",
	"medical":       "Medical",
	"sick":          "Medical",
	"casual":        "Casual",
	"unpaid":        "Unpaid",
	"maternity":     "Maternity",
	"paternity":     "Paternity",
	"compassionate": "Compassionate",
	"study":         "Exam",
	"exam":          "Exam",
}

func leaveTypeAliases(canonical string) []string {
	switch canonical {
	case "Annual":
		return []string{"annual", "earned"}
	case "Medical":
		return []string{"medical", "sick"}
	case "Exam":
		return []string{"exam", "study"}
	default:
		return []string{strings.ToLower(canonical)}
	}
}

func filterLeaveTypeAliases(raw string) []string {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	if cleaned == "" || cleaned == "all" {
		return nil
	}
	if canon, ok := canonicalLeaveTypes[cleaned]; ok {
		return leaveTypeAliases(canon)
	}
	return []string{cleaned}
}

var leaveLikeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

func escapeLeaveLikePattern(raw string) string {
	return leaveLikeEscaper.Replace(raw)
}

type Service struct {
	pool    *pgxpool.Pool
	queries *sqlc.Queries
	cache   *cache.Store
	clock   *timeutil.Clock
}

func NewService(pool *pgxpool.Pool, queries *sqlc.Queries, cacheStore *cache.Store, clock *timeutil.Clock) *Service {
	return &Service{
		pool:    pool,
		queries: queries,
		cache:   cacheStore,
		clock:   clock,
	}
}

func isLeaveTypeAllowedForGender(leaveType string, gender *string) bool {
	if gender == nil {
		return true
	}
	g := strings.ToLower(strings.TrimSpace(*gender))
	switch {
	case g == "male" && strings.EqualFold(leaveType, "Maternity"):
		return false
	case g == "female" && strings.EqualFold(leaveType, "Paternity"):
		return false
	default:
		return true
	}
}

func balancesCacheKey(userID uuid.UUID) string {
	return "omni:leaves:balances:" + userID.String()
}

func (s *Service) GetMyBalances(ctx context.Context, userID uuid.UUID) ([]LeaveBalanceDto, error) {
	key := balancesCacheKey(userID)
	if s.cache != nil {
		var cached []LeaveBalanceDto
		if s.cache.GetJSON(ctx, key, &cached) {
			return cached, nil
		}
	}

	var gender *string
	if err := s.pool.QueryRow(ctx, `SELECT gender FROM users WHERE id = $1`, userID).Scan(&gender); err != nil {
		return nil, fmt.Errorf("loading user gender: %w", err)
	}

	rows, err := s.queries.ListEmployeeLeaveBalances(ctx, sqlc.ListEmployeeLeaveBalancesParams{
		UserID: userID,
		Year:   int32(s.clock.Now().Year()),
	})
	if err != nil {
		return nil, fmt.Errorf("loading leave balances: %w", err)
	}

	out := make([]LeaveBalanceDto, 0, len(rows))
	for _, r := range rows {
		if !isLeaveTypeAllowedForGender(r.LeaveType, gender) {
			continue
		}
		avail := max(0.0, r.AllocatedDays+r.CarriedOverDays-r.UsedDays-r.PendingDays)
		out = append(out, LeaveBalanceDto{
			LeaveType:       r.LeaveType,
			AllocatedDays:   r.AllocatedDays,
			UsedDays:        r.UsedDays,
			PendingDays:     r.PendingDays,
			CarriedOverDays: r.CarriedOverDays,
			AvailableDays:   avail,
		})
	}

	if s.cache != nil {
		_ = s.cache.SetJSON(ctx, key, out, 15*time.Minute)
	}
	return out, nil
}

func (s *Service) ListMyRequests(ctx context.Context, userID uuid.UUID, limit, offset int) (*httpx.PageResponse[LeaveRequestDto], error) {
	g, gctx := errgroup.WithContext(ctx)
	var total int32
	var rows []sqlc.ListMyLeaveRequestsRow

	g.Go(func() error {
		var err error
		total, err = s.queries.CountMyLeaveRequests(gctx, userID)
		return err
	})
	g.Go(func() error {
		var err error
		rows, err = s.queries.ListMyLeaveRequests(gctx, sqlc.ListMyLeaveRequestsParams{
			UserID: userID,
			Limit:  int32(limit),
			Offset: int32(offset),
		})
		return err
	})

	if err := g.Wait(); err != nil {
		return nil, fmt.Errorf("listing user leave requests: %w", err)
	}

	items := make([]LeaveRequestDto, 0, len(rows))
	for _, r := range rows {
		dept := "General"
		if r.DepartmentName != nil && strings.TrimSpace(*r.DepartmentName) != "" {
			dept = strings.TrimSpace(*r.DepartmentName)
		}
		items = append(items, LeaveRequestDto{
			ID:               r.ID.String(),
			Code:             r.Code,
			Version:          r.Version,
			EmployeeID:       r.UserID.String(),
			EmployeeName:     r.EmployeeName,
			EmployeeCode:     r.EmployeeCode,
			DepartmentName:   dept,
			AvatarURL:        r.AvatarUrl,
			LeaveType:        r.LeaveType,
			StartDate:        dateStr(r.StartDate),
			EndDate:          dateStr(r.EndDate),
			DaysCount:        r.DaysCount,
			IsHalfDay:        r.IsHalfDay,
			HalfDayPeriod:    r.HalfDayPeriod,
			Reason:           r.Reason,
			Status:           strings.ToLower(r.Status),
			ApproverID:       uuidPtrStr(r.ApproverID),
			ManagerComment:   r.ManagerComment,
			HROverrideReason: r.HrOverrideReason,
			AttachmentURL:    r.AttachmentUrl,
			AppliedOn:        r.AppliedOn,
			UpdatedAt:        r.UpdatedAt,
		})
	}

	t := int(total)
	return &httpx.PageResponse[LeaveRequestDto]{
		Data: items,
		Meta: httpx.PageMeta{
			Total:   t,
			Limit:   limit,
			Offset:  offset,
			HasMore: offset+len(items) < t,
		},
	}, nil
}

// GetDetail implements GET /api/v1/leaves/{id} so detail pages never need to download multiple list endpoints.
func (s *Service) GetDetail(ctx context.Context, caller *middleware.CallerIdentity, requestID uuid.UUID) (*LeaveRequestDetailDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	row, err := s.queries.GetLeaveRequestDetailByID(ctx, sqlc.GetLeaveRequestDetailByIDParams{
		ID:    requestID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Leave request not found")
		}
		return nil, fmt.Errorf("loading leave request detail: %w", err)
	}

	isSelf := row.UserID == caller.UserID
	isDirectApprover := (row.ApproverID != nil && *row.ApproverID == caller.UserID) ||
		(row.ManagerID != nil && *row.ManagerID == caller.UserID)
	hasOverride := caller.IsOrgAdmin || caller.HasPermission("leaves:override")
	canSeeBalanceDetails := hasOverride || caller.HasPermission("leaves:records")
	hasOrgView := canSeeBalanceDetails || caller.HasPermission("leaves:approve", "audit:view")

	if !isSelf && !isDirectApprover && !hasOrgView {
		return nil, httpx.Forbidden("You do not have permission to view this leave request")
	}

	g, gctx := errgroup.WithContext(ctx)
	var auditRows []sqlc.ListLeaveRequestAuditTrailRow
	var empBalanceRows []sqlc.ListEmployeeLeaveBalancesRow

	g.Go(func() error {
		var qErr error
		auditRows, qErr = s.queries.ListLeaveRequestAuditTrail(gctx, requestID)
		if qErr != nil {
			return fmt.Errorf("loading leave audit trail: %w", qErr)
		}
		return nil
	})

	if canSeeBalanceDetails {
		reqYear := s.clock.Now().Year()
		if row.StartDate.Valid {
			reqYear = row.StartDate.Time.Year()
		}
		g.Go(func() error {
			var qErr error
			empBalanceRows, qErr = s.queries.ListEmployeeLeaveBalances(gctx, sqlc.ListEmployeeLeaveBalancesParams{
				UserID: row.UserID,
				Year:   int32(reqYear),
			})
			if qErr != nil {
				return fmt.Errorf("loading employee leave balances: %w", qErr)
			}
			return nil
		})
	}

	var targetGender *string
	if canSeeBalanceDetails {
		g.Go(func() error {
			_ = s.pool.QueryRow(gctx, `SELECT gender FROM users WHERE id = $1`, row.UserID).Scan(&targetGender)
			return nil
		})
	}

	if err := g.Wait(); err != nil {
		return nil, err
	}

	var remBalance, allocDays, usedDays *float64
	var empBalances []LeaveBalanceDto
	if canSeeBalanceDetails {
		empBalances = make([]LeaveBalanceDto, 0, len(empBalanceRows))
		reqCanon := canonicalLeaveTypes[strings.ToLower(strings.TrimSpace(row.LeaveType))]
		if reqCanon == "" {
			reqCanon = row.LeaveType
		}
		for _, b := range empBalanceRows {
			if !isLeaveTypeAllowedForGender(b.LeaveType, targetGender) {
				continue
			}
			totalAlloc := b.AllocatedDays + b.CarriedOverDays
			avail := max(0.0, totalAlloc-b.UsedDays-b.PendingDays)
			item := LeaveBalanceDto{
				LeaveType:       b.LeaveType,
				AllocatedDays:   totalAlloc,
				UsedDays:        b.UsedDays,
				PendingDays:     b.PendingDays,
				CarriedOverDays: b.CarriedOverDays,
				AvailableDays:   avail,
			}
			empBalances = append(empBalances, item)

			balCanon := canonicalLeaveTypes[strings.ToLower(strings.TrimSpace(b.LeaveType))]
			if balCanon == "" {
				balCanon = b.LeaveType
			}
			if strings.EqualFold(balCanon, reqCanon) {
				rem := avail
				alloc := totalAlloc
				used := b.UsedDays
				remBalance = &rem
				allocDays = &alloc
				usedDays = &used
			}
		}
	}

	trail := make([]LeaveAuditStepDto, 0, len(auditRows))
	for _, a := range auditRows {
		actorName := "System"
		if a.ActorName != nil && *a.ActorName != "" {
			actorName = *a.ActorName
		}
		actorRole := "employee"
		if a.ActorRole != nil {
			actorRole = auth.NormalizeRole(*a.ActorRole, false)
		}
		trail = append(trail, LeaveAuditStepDto{
			ID:         a.ID.String(),
			Action:     strings.ToLower(a.Action),
			FromStatus: a.FromStatus,
			ToStatus:   a.ToStatus,
			Comment:    a.Comment,
			ActorID:    uuidPtrStr(a.ActorID),
			ActorName:  actorName,
			ActorRole:  actorRole,
			CreatedAt:  a.CreatedAt,
		})
	}

	dept := "General"
	if row.DepartmentName != nil && strings.TrimSpace(*row.DepartmentName) != "" {
		dept = strings.TrimSpace(*row.DepartmentName)
	}

	isPending := row.Status == "pending_manager"
	canApprove := isPending && !isSelf && (isDirectApprover || hasOverride)
	isEmergencyOverride := canApprove && !isDirectApprover && hasOverride

	return &LeaveRequestDetailDto{
		LeaveRequestDto: LeaveRequestDto{
			ID:               row.ID.String(),
			Code:             row.Code,
			Version:          row.Version,
			EmployeeID:       row.UserID.String(),
			EmployeeName:     row.EmployeeName,
			EmployeeCode:     row.EmployeeCode,
			DepartmentName:   dept,
			AvatarURL:        row.AvatarUrl,
			LeaveType:        row.LeaveType,
			StartDate:        dateStr(row.StartDate),
			EndDate:          dateStr(row.EndDate),
			DaysCount:        row.DaysCount,
			IsHalfDay:        row.IsHalfDay,
			HalfDayPeriod:    row.HalfDayPeriod,
			Reason:           row.Reason,
			Status:           strings.ToLower(row.Status),
			ApproverID:       uuidPtrStr(row.ApproverID),
			ApproverName:     row.ApproverName,
			ManagerComment:   row.ManagerComment,
			HROverrideReason: row.HrOverrideReason,
			AttachmentURL:    row.AttachmentUrl,
			AppliedOn:        row.AppliedOn,
			UpdatedAt:        row.UpdatedAt,
		},
		CanApprove:          canApprove,
		IsEmergencyOverride: isEmergencyOverride,
		RemainingBalance:    remBalance,
		AllocatedDays:       allocDays,
		UsedDays:            usedDays,
		EmployeeBalances:    empBalances,
		AuditTrail:          trail,
	}, nil
}

// ListRecords implements GET /api/v1/leaves/records using parameterized set-based SQL queries (zero N+1, zero memory post-filtering).
func (s *Service) ListRecords(ctx context.Context, orgID uuid.UUID, in *ListLeaveRecordsInput) (*LeaveRecordsPayloadDto, error) {
	now := s.clock.Now()
	targetYear := now.Year()
	if in != nil && in.Year >= 2000 && in.Year <= 2100 {
		targetYear = in.Year
	}

	var rangeStart, rangeEnd time.Time
	if in != nil && in.Month >= 1 && in.Month <= 12 {
		rangeStart = time.Date(targetYear, time.Month(in.Month), 1, 0, 0, 0, 0, time.UTC)
		rangeEnd = rangeStart.AddDate(0, 1, -1)
	} else {
		rangeStart = time.Date(targetYear, time.January, 1, 0, 0, 0, 0, time.UTC)
		rangeEnd = time.Date(targetYear, time.December, 31, 0, 0, 0, 0, time.UTC)
	}

	curMonthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	curMonthEnd := curMonthStart.AddDate(0, 1, -1)
	todayIso := now.Format("2006-01-02")

	statusFilter := "approved"
	var leaveTypeCandidates []string
	deptFilter := ""
	searchPattern := ""
	if in != nil {
		if st := strings.ToLower(strings.TrimSpace(in.Status)); st != "" {
			statusFilter = st
		}
		leaveTypeCandidates = filterLeaveTypeAliases(in.LeaveType)
		if dp := strings.ToLower(strings.TrimSpace(in.Department)); dp != "" && dp != "all" {
			deptFilter = dp
		}
		if q := strings.TrimSpace(in.Search); q != "" {
			searchPattern = "%" + escapeLeaveLikePattern(q) + "%"
		}
	}
	hasLeaveTypeFilter := len(leaveTypeCandidates) > 0
	if leaveTypeCandidates == nil {
		leaveTypeCandidates = []string{}
	}

	type rawRecord struct {
		item  LeaveRecordItemDto
		empID uuid.UUID
	}

	var (
		collected   []rawRecord
		empUUIDs    []uuid.UUID
		departments []string
		summary     LeaveRecordsSummaryDto
	)

	g, gctx := errgroup.WithContext(ctx)

	g.Go(func() error {
		const sqlRecords = `
			SELECT
				lr.id,
				lr.code,
				lr.version,
				u.id AS emp_id,
				u.name AS emp_name,
				u.employee_code,
				COALESCE(NULLIF(TRIM(u.department_name), ''), 'General') AS dept_name,
				u.designation,
				u.avatar_url,
				lr.leave_type,
				to_char(lr.start_date, 'YYYY-MM-DD') AS start_date,
				to_char(lr.end_date, 'YYYY-MM-DD') AS end_date,
				COALESCE(lr.days_count, 0)::float8 AS days_count,
				lr.is_half_day,
				lr.half_day_period,
				lr.reason,
				lr.status,
				lr.approver_id,
				mgr.name AS approver_name,
				lr.applied_on
			FROM leave_requests lr
			INNER JOIN users u ON u.id = lr.user_id
			LEFT JOIN users mgr ON mgr.id = lr.approver_id
			WHERE lr.org_id = $1
			  AND lr.status <> 'draft'
			  AND lr.start_date <= $3::date
			  AND lr.end_date >= $2::date
			  AND (
			      $4::text = 'all'
			      OR ($4::text = 'approved' AND lr.status = 'approved')
			      OR ($4::text = 'pending' AND lr.status IN ('pending_manager', 'pending_hr'))
			      OR ($4::text = 'rejected' AND lr.status IN ('rejected', 'cancelled'))
			  )
			  AND ($5::boolean = false OR lower(lr.leave_type) = ANY($6::text[]))
			  AND ($7::text = '' OR lower(COALESCE(NULLIF(TRIM(u.department_name), ''), 'General')) = $7::text)
			  AND (
			      $8::text = ''
			      OR u.name ILIKE $8 ESCAPE '\'
			      OR COALESCE(u.employee_code, '') ILIKE $8 ESCAPE '\'
			      OR COALESCE(NULLIF(TRIM(u.department_name), ''), 'General') ILIKE $8 ESCAPE '\'
			      OR lr.code ILIKE $8 ESCAPE '\'
			  )
			ORDER BY lr.start_date DESC, lr.applied_on DESC;
		`

		rows, err := s.pool.Query(
			gctx,
			sqlRecords,
			orgID,
			rangeStart.Format("2006-01-02"),
			rangeEnd.Format("2006-01-02"),
			statusFilter,
			hasLeaveTypeFilter,
			leaveTypeCandidates,
			deptFilter,
			searchPattern,
		)
		if err != nil {
			return fmt.Errorf("querying leave records: %w", err)
		}
		defer rows.Close()

		localCollected := make([]rawRecord, 0, 32)
		empUUIDSet := make(map[uuid.UUID]struct{})
		localEmpUUIDs := make([]uuid.UUID, 0, 16)

		for rows.Next() {
			var rec LeaveRecordItemDto
			var empID uuid.UUID
			var appUUID *uuid.UUID
			if scanErr := rows.Scan(
				&rec.ID,
				&rec.Code,
				&rec.Version,
				&empID,
				&rec.EmployeeName,
				&rec.EmployeeCode,
				&rec.DepartmentName,
				&rec.Designation,
				&rec.AvatarURL,
				&rec.LeaveType,
				&rec.StartDate,
				&rec.EndDate,
				&rec.DaysCount,
				&rec.IsHalfDay,
				&rec.HalfDayPeriod,
				&rec.Reason,
				&rec.Status,
				&appUUID,
				&rec.ApproverName,
				&rec.AppliedOn,
			); scanErr != nil {
				return fmt.Errorf("scanning leave record: %w", scanErr)
			}

			rec.EmployeeID = empID.String()
			rec.Status = strings.ToLower(rec.Status)
			if appUUID != nil {
				s := appUUID.String()
				rec.ApproverID = &s
			}

			if _, seen := empUUIDSet[empID]; !seen {
				empUUIDSet[empID] = struct{}{}
				localEmpUUIDs = append(localEmpUUIDs, empID)
			}
			rec.EmployeeBalances = []LeaveBalanceDto{}
			localCollected = append(localCollected, rawRecord{item: rec, empID: empID})
		}
		if err := rows.Err(); err != nil {
			return fmt.Errorf("iterating leave records: %w", err)
		}

		collected = localCollected
		empUUIDs = localEmpUUIDs
		return nil
	})

	g.Go(func() error {
		const sqlDepts = `
			SELECT DISTINCT COALESCE(NULLIF(TRIM(u.department_name), ''), 'General') AS dept
			FROM leave_requests lr
			INNER JOIN users u ON u.id = lr.user_id
			WHERE lr.org_id = $1
			  AND lr.status <> 'draft'
			ORDER BY dept ASC;
		`
		dRows, err := s.pool.Query(gctx, sqlDepts, orgID)
		if err != nil {
			return fmt.Errorf("querying leave record departments: %w", err)
		}
		defer dRows.Close()

		depts := make([]string, 0, 8)
		for dRows.Next() {
			var d string
			if scanErr := dRows.Scan(&d); scanErr != nil {
				return fmt.Errorf("scanning leave record department: %w", scanErr)
			}
			if d != "" {
				depts = append(depts, d)
			}
		}
		if err := dRows.Err(); err != nil {
			return fmt.Errorf("iterating leave record departments: %w", err)
		}
		departments = depts
		return nil
	})

	g.Go(func() error {
		const sqlSummary = `
			SELECT
				COUNT(DISTINCT CASE WHEN lr.status = 'approved' AND lr.start_date <= $3::date AND lr.end_date >= $2::date THEN lr.user_id END)::int AS this_month_employees,
				ROUND(COALESCE(SUM(CASE WHEN lr.status = 'approved' AND lr.start_date <= $3::date AND lr.end_date >= $2::date THEN lr.days_count ELSE 0 END), 0)::numeric, 2)::float8 AS this_month_days,
				COUNT(DISTINCT CASE WHEN lr.status = 'approved' AND lr.start_date <= $4::date AND lr.end_date >= $4::date THEN lr.user_id END)::int AS on_leave_today
			FROM leave_requests lr
			WHERE lr.org_id = $1;
		`
		if err := s.pool.QueryRow(
			gctx,
			sqlSummary,
			orgID,
			curMonthStart.Format("2006-01-02"),
			curMonthEnd.Format("2006-01-02"),
			todayIso,
		).Scan(&summary.ThisMonthEmployees, &summary.ThisMonthDays, &summary.OnLeaveToday); err != nil {
			return fmt.Errorf("querying leave record summary: %w", err)
		}
		return nil
	})

	if err := g.Wait(); err != nil {
		return nil, err
	}

	byUserAll := make(map[string][]LeaveBalanceDto, len(empUUIDs))
	byUserType := make(map[string]LeaveBalanceDto, len(empUUIDs)*4)

	if len(empUUIDs) > 0 {
		const sqlBalances = `
			SELECT
				lb.user_id,
				u.gender,
				lb.leave_type,
				(COALESCE(lb.allocated_days, 0) + COALESCE(lb.carried_over_days, 0))::float8 AS total_allocated,
				COALESCE(lb.used_days, 0)::float8 AS used_days,
				COALESCE(lb.pending_days, 0)::float8 AS pending_days,
				COALESCE(lb.carried_over_days, 0)::float8 AS carried_over_days,
				GREATEST(0, COALESCE(lb.allocated_days, 0) + COALESCE(lb.carried_over_days, 0) - COALESCE(lb.used_days, 0) - COALESCE(lb.pending_days, 0))::float8 AS available_days
			FROM leave_balances lb
			INNER JOIN users u ON u.id = lb.user_id
			WHERE lb.user_id = ANY($1::uuid[])
			  AND lb.year = $2
			ORDER BY lb.leave_type ASC;
		`
		bRows, bErr := s.pool.Query(ctx, sqlBalances, empUUIDs, targetYear)
		if bErr != nil {
			return nil, fmt.Errorf("querying leave record balances: %w", bErr)
		}
		defer bRows.Close()

		for bRows.Next() {
			var uid uuid.UUID
			var gender *string
			var b LeaveBalanceDto
			if scanErr := bRows.Scan(
				&uid,
				&gender,
				&b.LeaveType,
				&b.AllocatedDays,
				&b.UsedDays,
				&b.PendingDays,
				&b.CarriedOverDays,
				&b.AvailableDays,
			); scanErr != nil {
				return nil, fmt.Errorf("scanning leave record balance: %w", scanErr)
			}
			if !isLeaveTypeAllowedForGender(b.LeaveType, gender) {
				continue
			}
			uidStr := uid.String()
			byUserAll[uidStr] = append(byUserAll[uidStr], b)

			canon := strings.ToLower(strings.TrimSpace(b.LeaveType))
			if mapped, ok := canonicalLeaveTypes[canon]; ok {
				canon = strings.ToLower(mapped)
			}
			byUserType[uidStr+":"+canon] = b
		}
		if err := bRows.Err(); err != nil {
			return nil, fmt.Errorf("iterating leave record balances: %w", err)
		}
	}

	records := make([]LeaveRecordItemDto, 0, len(collected))
	for _, r := range collected {
		item := r.item
		if all, ok := byUserAll[item.EmployeeID]; ok && len(all) > 0 {
			item.EmployeeBalances = all
		}
		canon := strings.ToLower(strings.TrimSpace(item.LeaveType))
		if mapped, ok := canonicalLeaveTypes[canon]; ok {
			canon = strings.ToLower(mapped)
		}
		if matched, ok := byUserType[item.EmployeeID+":"+canon]; ok {
			avail := matched.AvailableDays
			alloc := matched.AllocatedDays
			used := matched.UsedDays
			item.RemainingBalance = &avail
			item.AllocatedDays = &alloc
			item.UsedDays = &used
		}
		records = append(records, item)
	}

	return &LeaveRecordsPayloadDto{
		Year:        targetYear,
		Departments: departments,
		Summary:     summary,
		Records:     records,
	}, nil
}

func (s *Service) CreateRequest(ctx context.Context, caller *middleware.CallerIdentity, in CreateLeaveBody) (*LeaveRequestDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	canonicalType, ok := canonicalLeaveTypes[strings.ToLower(strings.TrimSpace(in.LeaveType))]
	if !ok {
		return nil, httpx.ValidationError("Unknown leaveType: " + in.LeaveType)
	}

	startT, err := timeutil.ParseISODate(strings.TrimSpace(in.StartDate))
	if err != nil {
		return nil, httpx.ValidationError("Invalid startDate (expected YYYY-MM-DD)")
	}
	endT, err := timeutil.ParseISODate(strings.TrimSpace(in.EndDate))
	if err != nil {
		return nil, httpx.ValidationError("Invalid endDate (expected YYYY-MM-DD)")
	}
	if endT.Before(startT) {
		return nil, httpx.ValidationError("endDate cannot be earlier than startDate")
	}
	if in.IsHalfDay && !startT.Equal(endT) {
		return nil, httpx.ValidationError("Half-day leave can only be requested for a single day")
	}

	startPg := pgtype.Date{Time: startT, Valid: true}
	endPg := pgtype.Date{Time: endT, Valid: true}
	reason := strings.TrimSpace(in.Reason)
	if reason == "" {
		return nil, httpx.ValidationError("reason is required")
	}

	g, gctx := errgroup.WithContext(ctx)
	var (
		userCtx  sqlc.GetUserLeaveRoutingContextRow
		gender   *string
		holidays []sqlc.ListOrgHolidaysForRangeRow
		policies []sqlc.ListOrgLeavePoliciesRow
	)

	g.Go(func() error {
		var err error
		userCtx, err = s.queries.GetUserLeaveRoutingContext(gctx, caller.UserID)
		return err
	})
	g.Go(func() error {
		return s.pool.QueryRow(gctx, `SELECT gender FROM users WHERE id = $1`, caller.UserID).Scan(&gender)
	})
	g.Go(func() error {
		var err error
		holidays, err = s.queries.ListOrgHolidaysForRange(gctx, sqlc.ListOrgHolidaysForRangeParams{
			OrgID:     &orgID,
			StartDate: startPg,
			EndDate:   endPg,
		})
		return err
	})
	g.Go(func() error {
		var err error
		policies, err = s.queries.ListOrgLeavePolicies(gctx, orgID)
		return err
	})

	if err := g.Wait(); err != nil {
		return nil, fmt.Errorf("loading leave routing context: %w", err)
	}

	if !isLeaveTypeAllowedForGender(canonicalType, gender) {
		return nil, httpx.BadRequest("LEAVE_GENDER_RESTRICTED", fmt.Sprintf("%s leave is not available for your profile", canonicalType))
	}

	holidaySet := make(map[string]struct{}, len(holidays))
	for _, h := range holidays {
		if h.BranchID == nil || (userCtx.BranchID != nil && *h.BranchID == *userCtx.BranchID) {
			holidaySet[dateStr(h.Date)] = struct{}{}
		}
	}

	daysCount := 0.5
	if !in.IsHalfDay {
		daysCount = float64(calculateWorkingDays(startT, endT, holidaySet))
		if daysCount <= 0 {
			daysCount = 1.0
		}
	}

	for _, pol := range policies {
		if canonicalLeaveTypes[strings.ToLower(strings.TrimSpace(pol.LeaveType))] == canonicalType {
			if in.IsHalfDay && !pol.AllowHalfDay {
				return nil, httpx.BadRequest("HALF_DAY_NOT_ALLOWED", fmt.Sprintf("Half-day requests are not allowed for %s leave", canonicalType))
			}
			if canonicalType == "Medical" && daysCount > float64(pol.MedicalCertThresholdDays) &&
				(in.AttachmentURL == nil || strings.TrimSpace(*in.AttachmentURL) == "") {
				return nil, httpx.BadRequest(
					"MEDICAL_CERT_REQUIRED",
					fmt.Sprintf("A medical certificate attachment is required for medical leave exceeding %d days", pol.MedicalCertThresholdDays),
				)
			}
			break
		}
	}

	newPeriod := normalizeHalfDayPeriod(in.HalfDayPeriod)
	code := generateLeaveCode()
	year := int32(s.clock.Now().Year())
	aliases := leaveTypeAliases(canonicalType)

	var created sqlc.InsertLeaveRequestRow
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)

		overlaps, txErr := qtx.ListOverlappingLeaveRequests(ctx, sqlc.ListOverlappingLeaveRequestsParams{
			UserID:    caller.UserID,
			StartDate: startPg,
			EndDate:   endPg,
		})
		if txErr != nil {
			return txErr
		}

		for _, existing := range overlaps {
			sameSingleDay := existing.StartDate.Time.Equal(existing.EndDate.Time) &&
				startT.Equal(endT) &&
				existing.StartDate.Time.Equal(startT)
			existingPeriod := normalizeHalfDayPeriod(existing.HalfDayPeriod)
			if sameSingleDay &&
				existing.LeaveType != canonicalType &&
				existing.IsHalfDay &&
				in.IsHalfDay &&
				existingPeriod != "" &&
				newPeriod != "" &&
				existingPeriod != newPeriod {
				continue
			}
			return httpx.Conflict(
				"LEAVE_DATE_OVERLAP",
				fmt.Sprintf("Dates overlap with existing leave request %s (%s to %s)", existing.Code, dateStr(existing.StartDate), dateStr(existing.EndDate)),
			)
		}

		lockedBal, txErr := qtx.LockUserLeaveBalanceByAliases(ctx, sqlc.LockUserLeaveBalanceByAliasesParams{
			UserID:  caller.UserID,
			Year:    year,
			Aliases: aliases,
		})
		if txErr != nil {
			if errors.Is(txErr, pgx.ErrNoRows) {
				return httpx.BadRequest("BALANCE_NOT_CONFIGURED", fmt.Sprintf("No %s leave balance is configured for %d", canonicalType, year))
			}
			return txErr
		}

		if _, txErr = qtx.ReserveLeaveBalancePendingDays(ctx, sqlc.ReserveLeaveBalancePendingDaysParams{
			ID:   lockedBal.ID,
			Days: floatToNumeric(daysCount, 2),
		}); txErr != nil {
			if errors.Is(txErr, pgx.ErrNoRows) {
				return httpx.BadRequest("INSUFFICIENT_LEAVE_BALANCE", fmt.Sprintf("Insufficient %s leave balance", canonicalType))
			}
			return txErr
		}

		var periodPtr *string
		if newPeriod != "" {
			periodPtr = &newPeriod
		}

		created, txErr = qtx.InsertLeaveRequest(ctx, sqlc.InsertLeaveRequestParams{
			OrgID:         &orgID,
			Code:          code,
			UserID:        caller.UserID,
			LeaveType:     canonicalType,
			StartDate:     startPg,
			EndDate:       endPg,
			IsHalfDay:     in.IsHalfDay,
			HalfDayPeriod: periodPtr,
			DaysCount:     floatToNumeric(daysCount, 2),
			Reason:        reason,
			ApproverID:    userCtx.ManagerID,
			AttachmentUrl: trimPtr(in.AttachmentURL),
		})
		if txErr != nil {
			return txErr
		}

		toStatus := "pending_manager"
		return qtx.InsertLeaveAuditLog(ctx, sqlc.InsertLeaveAuditLogParams{
			OrgID:     &orgID,
			RequestID: created.ID,
			ActorID:   &caller.UserID,
			Action:    "SUBMIT",
			ToStatus:  &toStatus,
			Comment:   &reason,
		})
	})
	if err != nil {
		return nil, err
	}

	if s.cache != nil {
		s.cache.Delete(ctx, balancesCacheKey(caller.UserID))
	}

	return &LeaveRequestDto{
		ID:            created.ID.String(),
		Code:          created.Code,
		Version:       created.Version,
		EmployeeID:    userCtx.ID.String(),
		EmployeeName:  userCtx.Name,
		EmployeeCode:  userCtx.EmployeeCode,
		LeaveType:     created.LeaveType,
		StartDate:     dateStr(created.StartDate),
		EndDate:       dateStr(created.EndDate),
		DaysCount:     created.DaysCount,
		IsHalfDay:     created.IsHalfDay,
		HalfDayPeriod: created.HalfDayPeriod,
		Reason:        created.Reason,
		Status:        "pending_manager",
		ApproverID:    uuidPtrStr(created.ApproverID),
		AttachmentURL: created.AttachmentUrl,
		AppliedOn:     created.AppliedOn,
		UpdatedAt:     created.AppliedOn,
	}, nil
}

// ReviewRequest executes leave approval/rejection inside an atomic SELECT ... FOR UPDATE transaction
// with strict org_id isolation, anti-self-approval, optimistic version check, and alias-aware balance settlement.
func (s *Service) ReviewRequest(ctx context.Context, caller *middleware.CallerIdentity, requestID uuid.UUID, in ReviewLeaveBody) (*ReviewLeaveResultDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	isApprove := strings.EqualFold(in.Action, "approve")
	nextStatus := "rejected"
	if isApprove {
		nextStatus = "approved"
	}

	hasOverride := caller.IsOrgAdmin || caller.HasPermission("leaves:override")

	var result ReviewLeaveResultDto
	var targetUserID uuid.UUID

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)

		reqRow, txErr := qtx.GetLeaveRequestForReview(ctx, sqlc.GetLeaveRequestForReviewParams{
			ID:    requestID,
			OrgID: &orgID,
		})
		if txErr != nil {
			if errors.Is(txErr, pgx.ErrNoRows) {
				return httpx.NotFound("Leave request not found")
			}
			return txErr
		}

		if reqRow.Status != "pending_manager" {
			return httpx.Conflict("ALREADY_REVIEWED", "Leave request has already been processed and cannot be reviewed again")
		}
		if reqRow.UserID == caller.UserID {
			return httpx.Forbidden("Self-approval is strictly prohibited")
		}

		isDirectManager := reqRow.ApproverID != nil && *reqRow.ApproverID == caller.UserID
		if !isDirectManager && !hasOverride {
			return httpx.Forbidden("Only the assigned line manager or an HR administrator with 'leaves:override' can review this leave request")
		}

		if in.Version != nil && reqRow.Version != *in.Version {
			return httpx.Conflict("VERSION_CONFLICT", "Leave request was modified by another reviewer; please refresh and retry")
		}

		isOverride := !isDirectManager && hasOverride
		comment := trimPtr(in.Comment)
		if comment == nil {
			defComment := "Rejected"
			if isApprove {
				defComment = "Approved"
			}
			comment = &defComment
		}

		var overrideBy *uuid.UUID
		var overrideReason *string
		if isOverride {
			overrideBy = &caller.UserID
			r := *comment
			overrideReason = &r
		}

		updated, txErr := qtx.UpdateLeaveRequestDecision(ctx, sqlc.UpdateLeaveRequestDecisionParams{
			NextStatus:       nextStatus,
			ManagerComment:   comment,
			HrOverrideByID:   overrideBy,
			HrOverrideReason: overrideReason,
			ID:               requestID,
			OrgID:            &orgID,
			ExpectedVersion:  in.Version,
		})
		if txErr != nil {
			if errors.Is(txErr, pgx.ErrNoRows) {
				return httpx.Conflict("VERSION_CONFLICT", "Leave request was modified concurrently; please refresh and retry")
			}
			return txErr
		}

		canonical := canonicalLeaveTypes[strings.ToLower(strings.TrimSpace(reqRow.LeaveType))]
		if canonical == "" {
			canonical = reqRow.LeaveType
		}
		balYear := int32(reqRow.StartDate.Time.Year())
		if !reqRow.StartDate.Valid || balYear <= 2000 {
			balYear = int32(s.clock.Now().Year())
		}

		lockedBal, balErr := qtx.LockUserLeaveBalanceByAliases(ctx, sqlc.LockUserLeaveBalanceByAliasesParams{
			UserID:  reqRow.UserID,
			Year:    balYear,
			Aliases: leaveTypeAliases(canonical),
		})
		if balErr == nil {
			if txErr = qtx.SettleLeaveBalanceAfterReview(ctx, sqlc.SettleLeaveBalanceAfterReviewParams{
				ID:       lockedBal.ID,
				Days:     floatToNumeric(reqRow.DaysCount, 2),
				Approved: isApprove,
			}); txErr != nil {
				return txErr
			}
		}

		auditAction := "REJECT"
		if isApprove {
			auditAction = "APPROVE"
		}
		if isOverride {
			auditAction = "HR_OVERRIDE_" + auditAction
		}
		fromStatus := reqRow.Status
		if txErr = qtx.InsertLeaveAuditLog(ctx, sqlc.InsertLeaveAuditLogParams{
			OrgID:      &orgID,
			RequestID:  updated.ID,
			ActorID:    &caller.UserID,
			Action:     auditAction,
			FromStatus: &fromStatus,
			ToStatus:   &nextStatus,
			Comment:    comment,
		}); txErr != nil {
			return txErr
		}

		targetUserID = reqRow.UserID
		result = ReviewLeaveResultDto{
			ID:                  updated.ID.String(),
			Code:                updated.Code,
			Version:             updated.Version,
			EmployeeID:          reqRow.UserID.String(),
			EmployeeName:        reqRow.EmployeeName,
			LeaveType:           reqRow.LeaveType,
			DaysCount:           reqRow.DaysCount,
			Status:              updated.Status,
			ManagerComment:      updated.ManagerComment,
			IsEmergencyOverride: isOverride,
			HROverrideReason:    updated.HrOverrideReason,
			ReviewedBy:          caller.Email,
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	if s.cache != nil && targetUserID != uuid.Nil {
		s.cache.Delete(ctx, balancesCacheKey(targetUserID))
	}

	return &result, nil
}

func (s *Service) ListPolicies(ctx context.Context, orgID uuid.UUID) ([]LeavePolicyDto, error) {
	rows, err := s.queries.ListOrgLeavePolicies(ctx, orgID)
	if err != nil {
		return nil, fmt.Errorf("listing leave policies: %w", err)
	}

	if len(rows) == 0 {
		defaults := []struct {
			leaveType string
			days      float64
		}{
			{"Casual", 6},
			{"Annual", 10},
			{"Medical", 30},
			{"Unpaid", 30},
		}
		for _, d := range defaults {
			created, insErr := s.queries.UpsertOrgLeavePolicy(ctx, sqlc.UpsertOrgLeavePolicyParams{
				OrgID:                    orgID,
				LeaveType:                d.leaveType,
				AnnualEntitlement:        floatToNumeric(d.days, 2),
				AllowHalfDay:             true,
				MedicalCertThresholdDays: 2,
				IsActive:                 true,
			})
			if insErr == nil {
				rows = append(rows, sqlc.ListOrgLeavePoliciesRow(created))
			}
		}
	}

	out := make([]LeavePolicyDto, 0, len(rows))
	for _, p := range rows {
		out = append(out, LeavePolicyDto{
			ID:                       p.ID.String(),
			LeaveType:                p.LeaveType,
			AnnualEntitlement:        p.AnnualEntitlement,
			AllowHalfDay:             p.AllowHalfDay,
			MedicalCertThresholdDays: p.MedicalCertThresholdDays,
			IsActive:                 p.IsActive,
		})
	}
	return out, nil
}

func (s *Service) UpdatePolicies(ctx context.Context, orgID uuid.UUID, items []UpsertPolicyItem) ([]LeavePolicyDto, error) {
	out := make([]LeavePolicyDto, 0, len(items))
	err := database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		for _, item := range items {
			isActive := true
			if item.IsActive != nil {
				isActive = *item.IsActive
			}
			row, txErr := qtx.UpsertOrgLeavePolicy(ctx, sqlc.UpsertOrgLeavePolicyParams{
				OrgID:                    orgID,
				LeaveType:                strings.TrimSpace(item.LeaveType),
				AnnualEntitlement:        floatToNumeric(item.AnnualEntitlement, 2),
				AllowHalfDay:             item.AllowHalfDay,
				MedicalCertThresholdDays: max(item.MedicalCertThresholdDays, 0),
				IsActive:                 isActive,
			})
			if txErr != nil {
				return txErr
			}
			out = append(out, LeavePolicyDto{
				ID:                       row.ID.String(),
				LeaveType:                row.LeaveType,
				AnnualEntitlement:        row.AnnualEntitlement,
				AllowHalfDay:             row.AllowHalfDay,
				MedicalCertThresholdDays: row.MedicalCertThresholdDays,
				IsActive:                 row.IsActive,
			})
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("updating leave policies: %w", err)
	}
	return out, nil
}

func (s *Service) ListHolidays(ctx context.Context, orgID uuid.UUID, year int, branchIDRaw string) ([]HolidayDto, error) {
	var yearPtr *int32
	if year > 0 {
		y := int32(year)
		yearPtr = &y
	}
	var branchPtr *uuid.UUID
	if strings.TrimSpace(branchIDRaw) != "" {
		parsed, err := uuid.Parse(strings.TrimSpace(branchIDRaw))
		if err != nil {
			return nil, httpx.ValidationError("branchId must be a valid UUID")
		}
		branchPtr = &parsed
	}

	rows, err := s.queries.ListOrgHolidays(ctx, sqlc.ListOrgHolidaysParams{
		OrgID:    &orgID,
		Year:     yearPtr,
		BranchID: branchPtr,
	})
	if err != nil {
		return nil, fmt.Errorf("listing public holidays: %w", err)
	}

	out := make([]HolidayDto, 0, len(rows))
	for _, r := range rows {
		out = append(out, HolidayDto{
			ID:           r.ID.String(),
			Name:         r.Name,
			Date:         dateStr(r.Date),
			Year:         r.Year,
			BranchID:     uuidPtrStr(r.BranchID),
			BranchName:   r.BranchName,
			IsSubstitute: r.IsSubstitute,
		})
	}
	return out, nil
}

func (s *Service) CreateHoliday(ctx context.Context, orgID uuid.UUID, in CreateHolidayBody) (*HolidayDto, error) {
	name := strings.TrimSpace(in.Name)
	dt, err := timeutil.ParseISODate(strings.TrimSpace(in.Date))
	if err != nil || name == "" {
		return nil, httpx.ValidationError("Valid holiday name and YYYY-MM-DD date are required")
	}

	var branchUUID *uuid.UUID
	var branchName *string
	if in.BranchID != nil && strings.TrimSpace(*in.BranchID) != "" {
		parsed, parseErr := uuid.Parse(strings.TrimSpace(*in.BranchID))
		if parseErr != nil {
			return nil, httpx.ValidationError("Invalid branchId")
		}
		branchRow, bErr := s.queries.GetBranchByID(ctx, sqlc.GetBranchByIDParams{ID: parsed, OrgID: &orgID})
		if bErr != nil {
			if errors.Is(bErr, pgx.ErrNoRows) {
				return nil, httpx.BadRequest("INVALID_BRANCH", "Selected branch does not belong to your organization")
			}
			return nil, bErr
		}
		branchUUID = &branchRow.ID
		branchName = &branchRow.Name
	}

	created, err := s.queries.InsertPublicHoliday(ctx, sqlc.InsertPublicHolidayParams{
		OrgID:        &orgID,
		BranchID:     branchUUID,
		Name:         name,
		Date:         pgtype.Date{Time: dt, Valid: true},
		Year:         int32(dt.Year()),
		IsSubstitute: in.IsSubstitute,
	})
	if err != nil {
		return nil, fmt.Errorf("creating public holiday: %w", err)
	}

	return &HolidayDto{
		ID:           created.ID.String(),
		Name:         created.Name,
		Date:         dateStr(created.Date),
		Year:         created.Year,
		BranchID:     uuidPtrStr(created.BranchID),
		BranchName:   branchName,
		IsSubstitute: created.IsSubstitute,
	}, nil
}

func (s *Service) UpdateHoliday(ctx context.Context, orgID, holidayID uuid.UUID, in CreateHolidayBody) (*HolidayDto, error) {
	name := strings.TrimSpace(in.Name)
	dt, err := timeutil.ParseISODate(strings.TrimSpace(in.Date))
	if err != nil || name == "" {
		return nil, httpx.ValidationError("Valid holiday name and YYYY-MM-DD date are required")
	}

	var branchUUID *uuid.UUID
	var branchName *string
	if in.BranchID != nil && strings.TrimSpace(*in.BranchID) != "" {
		parsed, parseErr := uuid.Parse(strings.TrimSpace(*in.BranchID))
		if parseErr != nil {
			return nil, httpx.ValidationError("Invalid branchId")
		}
		branchRow, bErr := s.queries.GetBranchByID(ctx, sqlc.GetBranchByIDParams{ID: parsed, OrgID: &orgID})
		if bErr != nil {
			if errors.Is(bErr, pgx.ErrNoRows) {
				return nil, httpx.BadRequest("INVALID_BRANCH", "Selected branch does not belong to your organization")
			}
			return nil, bErr
		}
		branchUUID = &branchRow.ID
		branchName = &branchRow.Name
	}

	const sqlUpdateHoliday = `
		UPDATE public_holidays
		SET branch_id = $3,
		    name = $4,
		    date = $5,
		    year = $6,
		    is_substitute = $7
		WHERE id = $1 AND org_id = $2
		RETURNING id, branch_id, name, date, year, is_substitute;
	`
	var (
		updatedID           uuid.UUID
		updatedBranchID     *uuid.UUID
		updatedName         string
		updatedDate         pgtype.Date
		updatedYear         int32
		updatedIsSubstitute bool
	)
	if err := s.pool.QueryRow(
		ctx,
		sqlUpdateHoliday,
		holidayID,
		orgID,
		branchUUID,
		name,
		pgtype.Date{Time: dt, Valid: true},
		int32(dt.Year()),
		in.IsSubstitute,
	).Scan(
		&updatedID,
		&updatedBranchID,
		&updatedName,
		&updatedDate,
		&updatedYear,
		&updatedIsSubstitute,
	); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Holiday not found")
		}
		return nil, fmt.Errorf("updating public holiday: %w", err)
	}

	return &HolidayDto{
		ID:           updatedID.String(),
		Name:         updatedName,
		Date:         dateStr(updatedDate),
		Year:         updatedYear,
		BranchID:     uuidPtrStr(updatedBranchID),
		BranchName:   branchName,
		IsSubstitute: updatedIsSubstitute,
	}, nil
}

func (s *Service) DeleteHoliday(ctx context.Context, orgID, holidayID uuid.UUID) (*httpx.DeletedIDDto, error) {
	deleted, err := s.queries.DeletePublicHoliday(ctx, sqlc.DeletePublicHolidayParams{
		ID:    holidayID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Holiday not found")
		}
		return nil, err
	}
	return &httpx.DeletedIDDto{ID: deleted.String()}, nil
}

func calculateWorkingDays(start, end time.Time, holidaySet map[string]struct{}) int {
	days := 0
	for cur := start; !cur.After(end); cur = cur.AddDate(0, 0, 1) {
		wd := cur.Weekday()
		if wd == time.Saturday || wd == time.Sunday {
			continue
		}
		if _, isHoliday := holidaySet[cur.Format(timeutil.DateLayout)]; isHoliday {
			continue
		}
		days++
	}
	return days
}

func normalizeHalfDayPeriod(raw *string) string {
	if raw == nil {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(*raw)) {
	case "am", "morning", "first_half":
		return "am"
	case "pm", "afternoon", "second_half":
		return "pm"
	default:
		return ""
	}
}

func generateLeaveCode() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	n := 100000 + (binary.BigEndian.Uint32(b[:]) % 900000)
	return fmt.Sprintf("LR-%06d", n)
}

func floatToNumeric(val float64, scale int32) pgtype.Numeric {
	var mult float64 = 1
	for range scale {
		mult *= 10
	}
	return pgtype.Numeric{
		Int:   big.NewInt(int64(val * mult)),
		Exp:   -scale,
		Valid: true,
	}
}

func dateStr(d pgtype.Date) string {
	if !d.Valid {
		return ""
	}
	return d.Time.Format(timeutil.DateLayout)
}

func trimPtr(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	if t == "" {
		return nil
	}
	return &t
}

func uuidPtrStr(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}
