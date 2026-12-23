package dashboard

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/errgroup"

	"github.com/HHlaingSwan/core_hr/internal/modules/auth"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

type Service struct {
	pool  *pgxpool.Pool
	clock *timeutil.Clock
}

func NewService(pool *pgxpool.Pool, clock *timeutil.Clock) *Service {
	return &Service{pool: pool, clock: clock}
}

type accessScope struct {
	audience         string
	canSeeTeamStats  bool
	isTeamScoped     bool
	canReviewLeaves  bool
	canReviewAttend  bool
	canReviewClaims  bool
	hasLeaveOverride bool
}

func evaluateScope(caller *middleware.CallerIdentity) accessScope {
	role := auth.NormalizeRole(caller.Role, caller.IsOrgAdmin)
	isManager := role == "manager" && caller.HasPermission("leaves:approve", "attendance:approve")
	canSeeOrg := caller.IsOrgAdmin || (caller.HasPermission("employees:view") && caller.HasPermission("attendance:view"))
	canReviewLeaves := caller.IsOrgAdmin || caller.HasPermission("leaves:approve", "leaves:override")
	canReviewAttend := caller.IsOrgAdmin || caller.HasPermission("attendance:approve", "attendance:manage")
	canReviewClaims := caller.IsOrgAdmin || caller.HasPermission("claims:approve")
	hasOverride := caller.IsOrgAdmin || caller.HasPermission("leaves:override")

	audience := role
	if caller.IsOrgAdmin {
		audience = "org_admin"
	} else if role == "director" || role == "c_level" {
		audience = "executive"
	} else if isManager {
		audience = "manager"
	}

	return accessScope{
		audience:         audience,
		canSeeTeamStats:  canSeeOrg || isManager,
		isTeamScoped:     isManager && !caller.IsOrgAdmin && !caller.HasPermission("employees:manage"),
		canReviewLeaves:  canReviewLeaves,
		canReviewAttend:  canReviewAttend,
		canReviewClaims:  canReviewClaims,
		hasLeaveOverride: hasOverride,
	}
}

// GetSummary collapses 11 separate v1.0.0 dashboard queries into ONE single PostgreSQL CTE roundtrip.
func (s *Service) GetSummary(ctx context.Context, caller *middleware.CallerIdentity) (*DashboardSummaryDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	sc := evaluateScope(caller)
	today := s.clock.TodayISO()

	var mgrScope *uuid.UUID
	if sc.isTeamScoped {
		mgrScope = &caller.UserID
	}

	const cteQuery = `
		WITH scoped_staff AS (
			SELECT u.id, u.name
			FROM users u
			WHERE u.org_id = $1
			  AND u.active = true
			  AND u.is_org_admin = false
			  AND lower(u.role) <> 'org_admin'
			  AND ($2::uuid IS NULL OR u.manager_id = $2::uuid)
		),
		checked_in_cte AS (
			SELECT COUNT(DISTINCT ar.user_id)::int AS cnt
			FROM attendance_records ar
			INNER JOIN scoped_staff s ON s.id = ar.user_id
			WHERE ar.date = $3::date AND ar.clock_in_time IS NOT NULL
		),
		active_leaves_cte AS (
			SELECT lr.id, s.name AS employee, lr.leave_type, to_char(lr.end_date, 'YYYY-MM-DD') AS end_date, lr.user_id
			FROM leave_requests lr
			INNER JOIN scoped_staff s ON s.id = lr.user_id
			WHERE lr.org_id = $1
			  AND lr.start_date <= $3::date
			  AND lr.end_date >= $3::date
			  AND lr.status IN ('approved', 'pending_hr', 'sent_payroll', 'processing', 'completed')
			ORDER BY lr.end_date ASC
		),
		pending_leaves_cte AS (
			SELECT lr.id, u.name AS employee, lr.leave_type, to_char(lr.start_date, 'YYYY-MM-DD') AS start_date, lr.applied_on
			FROM leave_requests lr
			INNER JOIN users u ON u.id = lr.user_id
			WHERE lr.org_id = $1
			  AND lr.user_id <> $4::uuid
			  AND lr.status = 'pending_manager'
			  AND ($5::boolean = true OR lr.approver_id = $4::uuid)
			ORDER BY lr.applied_on ASC
		),
		pending_reg_cte AS (
			SELECT COUNT(*)::int AS cnt
			FROM attendance_regularizations reg
			INNER JOIN users u ON u.id = reg.user_id
			WHERE reg.org_id = $1
			  AND reg.status = 'pending'
			  AND ($2::uuid IS NULL OR u.manager_id = $2::uuid)
		),
		pending_outsite_cte AS (
			SELECT COUNT(*)::int AS cnt
			FROM attendance_records ar
			INNER JOIN users u ON u.id = ar.user_id
			WHERE ar.org_id = $1
			  AND ar.status = 'remote'
			  AND ar.approval_status = 'pending'
			  AND ($2::uuid IS NULL OR u.manager_id = $2::uuid)
		),
		pending_claims_cte AS (
			SELECT COUNT(*)::int AS cnt
			FROM expense_claims ec
			WHERE ec.org_id = $1
			  AND ec.status = 'Submitted'
		),
		holidays_cte AS (
			SELECT ph.name, to_char(ph.date, 'YYYY-MM-DD') AS date
			FROM public_holidays ph
			WHERE ph.org_id = $1 AND ph.date >= $3::date
			ORDER BY ph.date ASC
			LIMIT 3
		)
		SELECT
			(SELECT COUNT(*)::int FROM scoped_staff) AS headcount,
			(SELECT cnt FROM checked_in_cte) AS checked_in,
			(SELECT COUNT(DISTINCT user_id)::int FROM active_leaves_cte) AS on_leave,
			(SELECT COUNT(*)::int FROM pending_leaves_cte) AS pending_leaves_cnt,
			(SELECT cnt FROM pending_reg_cte) AS pending_reg_cnt,
			(SELECT cnt FROM pending_outsite_cte) AS pending_outsite_cnt,
			(SELECT cnt FROM pending_claims_cte) AS pending_claims_cnt,
			COALESCE((
				SELECT json_agg(row_to_json(t))
				FROM (SELECT id, employee, leave_type AS "leaveType", start_date AS "startDate" FROM pending_leaves_cte LIMIT 4) t
			), '[]'::json) AS pending_leaves_json,
			COALESCE((
				SELECT json_agg(row_to_json(t))
				FROM (SELECT id, employee, leave_type AS "leaveType", end_date AS "endDate" FROM active_leaves_cte LIMIT 4) t
			), '[]'::json) AS people_out_json,
			COALESCE((
				SELECT json_agg(row_to_json(t))
				FROM (SELECT name, date FROM holidays_cte) t
			), '[]'::json) AS holidays_json;
	`

	var (
		headcount         int
		checkedIn         int
		onLeave           int
		pendingLeavesCnt  int
		pendingRegCnt     int
		pendingOutsiteCnt int
		pendingClaimsCnt  int
		pendingLeavesRaw  []byte
		peopleOutRaw      []byte
		holidaysRaw       []byte
	)

	err = s.pool.QueryRow(
		ctx,
		cteQuery,
		orgID,
		mgrScope,
		today,
		caller.UserID,
		sc.hasLeaveOverride,
	).Scan(
		&headcount,
		&checkedIn,
		&onLeave,
		&pendingLeavesCnt,
		&pendingRegCnt,
		&pendingOutsiteCnt,
		&pendingClaimsCnt,
		&pendingLeavesRaw,
		&peopleOutRaw,
		&holidaysRaw,
	)
	if err != nil {
		return nil, fmt.Errorf("executing dashboard summary CTE: %w", err)
	}

	pendingLeaves := []PendingLeaveCardDto{}
	if sc.canReviewLeaves {
		_ = json.Unmarshal(pendingLeavesRaw, &pendingLeaves)
	} else {
		pendingLeavesCnt = 0
	}

	peopleOut := []PersonOutCardDto{}
	holidays := []UpcomingHolidayDto{}
	_ = json.Unmarshal(holidaysRaw, &holidays)

	var snap SnapshotCountsDto
	if sc.canSeeTeamStats {
		snap = SnapshotCountsDto{
			Employees: &headcount,
			CheckedIn: &checkedIn,
			OnLeave:   &onLeave,
		}
		_ = json.Unmarshal(peopleOutRaw, &peopleOut)
	}

	if !sc.canReviewAttend {
		pendingRegCnt = 0
		pendingOutsiteCnt = 0
	}
	if !sc.canReviewClaims {
		pendingClaimsCnt = 0
	}

	return &DashboardSummaryDto{
		Date:     today,
		Audience: sc.audience,
		Snapshot: snap,
		Pending: PendingQueueCountsDto{
			Leaves:                pendingLeavesCnt,
			AttendanceCorrections: pendingRegCnt,
			OutsitePunches:        pendingOutsiteCnt,
			Claims:                pendingClaimsCnt,
		},
		PendingLeaves: pendingLeaves,
		PeopleOut:     peopleOut,
		Holidays:      holidays,
	}, nil
}

func (s *Service) GetAnalytics(ctx context.Context, caller *middleware.CallerIdentity, rangeKey string) (*DashboardAnalyticsDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	sc := evaluateScope(caller)
	if !sc.canSeeTeamStats {
		return nil, httpx.Forbidden("Management dashboard analytics access required")
	}

	days := 14
	switch strings.ToLower(strings.TrimSpace(rangeKey)) {
	case "7d":
		days = 7
		rangeKey = "7d"
	case "30d":
		days = 30
		rangeKey = "30d"
	default:
		rangeKey = "14d"
	}

	now := s.clock.Now()
	endDay := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	startDay := endDay.AddDate(0, 0, -(days - 1))
	startISO := startDay.Format(timeutil.DateLayout)
	endISO := endDay.Format(timeutil.DateLayout)

	var mgrScope *uuid.UUID
	if sc.isTeamScoped {
		mgrScope = &caller.UserID
	}

	g, gctx := errgroup.WithContext(ctx)
	var trend []AttendanceTrendPointDto
	var depts []DepartmentPresenceDto

	g.Go(func() error {
		const trendSQL = `
			WITH scoped_staff AS (
				SELECT id
				FROM users
				WHERE org_id = $1
				  AND active = true
				  AND is_org_admin = false
				  AND lower(role) <> 'org_admin'
				  AND ($2::uuid IS NULL OR manager_id = $2::uuid)
			),
			days AS (
				SELECT gs::date AS d
				FROM generate_series($3::date, $4::date, interval '1 day') AS gs
			),
			daily_att AS (
				SELECT
					ar.date AS d,
					COUNT(DISTINCT CASE WHEN ar.clock_in_time IS NOT NULL THEN ar.user_id END)::int AS present,
					COUNT(DISTINCT CASE WHEN COALESCE(ar.late_minutes, 0) > 0 THEN ar.user_id END)::int AS late
				FROM attendance_records ar
				INNER JOIN scoped_staff s ON s.id = ar.user_id
				WHERE ar.date >= $3::date AND ar.date <= $4::date
				GROUP BY ar.date
			),
			daily_leave AS (
				SELECT
					days.d,
					COUNT(DISTINCT lr.user_id)::int AS on_leave
				FROM days
				INNER JOIN leave_requests lr
					ON lr.org_id = $1
				   AND lr.start_date <= days.d
				   AND lr.end_date >= days.d
				   AND lr.status IN ('approved', 'pending_hr', 'sent_payroll', 'processing', 'completed')
				INNER JOIN scoped_staff s ON s.id = lr.user_id
				GROUP BY days.d
			)
			SELECT
				to_char(days.d, 'YYYY-MM-DD') AS date,
				COALESCE(da.present, 0)::int AS present,
				COALESCE(da.late, 0)::int AS late,
				COALESCE(dl.on_leave, 0)::int AS on_leave
			FROM days
			LEFT JOIN daily_att da ON da.d = days.d
			LEFT JOIN daily_leave dl ON dl.d = days.d
			ORDER BY days.d ASC;
		`
		rows, err := s.pool.Query(gctx, trendSQL, orgID, mgrScope, startISO, endISO)
		if err != nil {
			return err
		}
		defer rows.Close()

		trend = make([]AttendanceTrendPointDto, 0, days)
		for rows.Next() {
			var p AttendanceTrendPointDto
			if err := rows.Scan(&p.Date, &p.Present, &p.Late, &p.OnLeave); err != nil {
				return err
			}
			trend = append(trend, p)
		}
		return rows.Err()
	})

	g.Go(func() error {
		const deptSQL = `
			SELECT
				COALESCE(NULLIF(TRIM(u.department_name), ''), 'General') AS department,
				COUNT(DISTINCT u.id)::int AS total,
				COUNT(DISTINCT CASE WHEN ar.date = $3::date AND ar.clock_in_time IS NOT NULL THEN ar.user_id END)::int AS present
			FROM users u
			LEFT JOIN attendance_records ar
				ON ar.user_id = u.id AND ar.date = $3::date
			WHERE u.org_id = $1
			  AND u.active = true
			  AND u.is_org_admin = false
			  AND lower(u.role) <> 'org_admin'
			  AND ($2::uuid IS NULL OR u.manager_id = $2::uuid)
			GROUP BY COALESCE(NULLIF(TRIM(u.department_name), ''), 'General')
			ORDER BY COUNT(DISTINCT u.id) DESC
			LIMIT 8;
		`
		rows, err := s.pool.Query(gctx, deptSQL, orgID, mgrScope, endISO)
		if err != nil {
			return err
		}
		defer rows.Close()

		depts = make([]DepartmentPresenceDto, 0, 8)
		for rows.Next() {
			var d DepartmentPresenceDto
			if err := rows.Scan(&d.Department, &d.Total, &d.Present); err != nil {
				return err
			}
			depts = append(depts, d)
		}
		return rows.Err()
	})

	if err := g.Wait(); err != nil {
		return nil, fmt.Errorf("executing dashboard analytics queries: %w", err)
	}

	return &DashboardAnalyticsDto{
		Range:              rangeKey,
		StartDate:          startISO,
		EndDate:            endISO,
		AttendanceTrend:    trend,
		DepartmentPresence: depts,
	}, nil
}
