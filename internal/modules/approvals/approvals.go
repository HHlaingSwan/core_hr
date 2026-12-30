package approvals

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/errgroup"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

type PendingCountsDto struct {
	Total          int `json:"total"`
	Leave          int `json:"leave"`
	Regularization int `json:"regularization"`
	Outsite        int `json:"outsite"`
	Claim          int `json:"claim"`
}

type LeaveQuotaSummaryDto struct {
	LeaveType     string  `json:"leaveType"`
	AllocatedDays float64 `json:"allocatedDays"`
	UsedDays      float64 `json:"usedDays"`
	PendingDays   float64 `json:"pendingDays"`
	AvailableDays float64 `json:"availableDays"`
}

func canonicalApprovalLeaveKey(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "annual", "earned":
		return "annual"
	case "sick", "medical":
		return "medical"
	case "study", "exam":
		return "exam"
	default:
		return strings.ToLower(strings.TrimSpace(raw))
	}
}

func approvalLeaveTypeAliases(raw string) []string {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	if cleaned == "" || cleaned == "all" {
		return nil
	}
	switch cleaned {
	case "annual", "earned":
		return []string{"annual", "earned"}
	case "sick", "medical":
		return []string{"sick", "medical"}
	case "study", "exam":
		return []string{"study", "exam"}
	default:
		return []string{cleaned}
	}
}

var approvalLikeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

func escapeApprovalLikePattern(raw string) string {
	return approvalLikeEscaper.Replace(raw)
}

type PendingLeaveItemDto struct {
	ID                  string                 `json:"id"`
	Code                string                 `json:"code"`
	Version             int32                  `json:"version"`
	EmployeeID          string                 `json:"employeeId"`
	EmployeeName        string                 `json:"employeeName"`
	EmployeeCode        string                 `json:"employeeCode"`
	DepartmentName      string                 `json:"departmentName"`
	AvatarURL           *string                `json:"avatarUrl,omitempty"`
	LeaveType           string                 `json:"leaveType"`
	StartDate           string                 `json:"startDate"`
	EndDate             string                 `json:"endDate"`
	DaysCount           float64                `json:"daysCount"`
	RemainingBalance    *float64               `json:"remainingBalance"`
	AllocatedDays       *float64               `json:"allocatedDays,omitempty"`
	UsedDays            *float64               `json:"usedDays,omitempty"`
	EmployeeBalances    []LeaveQuotaSummaryDto `json:"employeeBalances,omitempty"`
	IsHalfDay           bool                   `json:"isHalfDay"`
	HalfDayPeriod       *string                `json:"halfDayPeriod,omitempty"`
	Reason              string                 `json:"reason"`
	Status              string                 `json:"status,omitempty"`
	ApproverID          *string                `json:"approverId,omitempty"`
	CanDirectApprove    bool                   `json:"canDirectApprove"`
	IsEmergencyOverride bool                   `json:"isEmergencyOverride"`
	AppliedOn           time.Time              `json:"appliedOn"`
}

type PendingRegularizationItemDto struct {
	ID                string    `json:"id"`
	EmployeeID        string    `json:"employeeId"`
	EmployeeName      string    `json:"employeeName"`
	EmployeeCode      string    `json:"employeeCode"`
	DepartmentName    string    `json:"departmentName"`
	Date              string    `json:"date"`
	RequestedClockIn  *string   `json:"requestedClockIn"`
	RequestedClockOut *string   `json:"requestedClockOut"`
	Reason            string    `json:"reason"`
	CreatedAt         time.Time `json:"createdAt"`
}

type PendingOutsiteItemDto struct {
	ID             string   `json:"id"`
	EmployeeID     string   `json:"employeeId"`
	EmployeeName   string   `json:"employeeName"`
	EmployeeCode   string   `json:"employeeCode"`
	DepartmentName string   `json:"departmentName"`
	Date           string   `json:"date"`
	ClockInTime    *string  `json:"clockInTime"`
	ClockOutTime   *string  `json:"clockOutTime"`
	Latitude       *float64 `json:"latitude"`
	Longitude      *float64 `json:"longitude"`
	LocationName   *string  `json:"locationName"`
	Note           *string  `json:"note"`
}

type PendingClaimItemDto struct {
	ID             string    `json:"id"`
	EmployeeID     string    `json:"employeeId"`
	EmployeeName   string    `json:"employeeName"`
	EmployeeCode   string    `json:"employeeCode"`
	DepartmentName string    `json:"departmentName"`
	Title          string    `json:"title"`
	Category       string    `json:"category"`
	Amount         float64   `json:"amount"`
	Currency       string    `json:"currency"`
	ExpenseDate    string    `json:"expenseDate"`
	ReceiptURL     *string   `json:"receiptUrl,omitempty"`
	Notes          *string   `json:"notes,omitempty"`
	CreatedAt      time.Time `json:"createdAt"`
}

type UnifiedPendingApprovalsDto struct {
	Counts          PendingCountsDto               `json:"counts"`
	Leaves          []PendingLeaveItemDto          `json:"leaves"`
	Regularizations []PendingRegularizationItemDto `json:"regularizations"`
	Outsite         []PendingOutsiteItemDto        `json:"outsite"`
	Claims          []PendingClaimItemDto          `json:"claims"`
}

type ListPendingApprovalsInput struct {
	Type      string `query:"type" default:"all" enum:"all,leave,regularization,outsite,claim"`
	Status    string `query:"status" default:"pending"`
	LeaveType string `query:"leaveType"`
	Search    string `query:"search"`
}

type ListPendingApprovalsOutput struct {
	Body httpx.Response[UnifiedPendingApprovalsDto]
}

type Service struct {
	pool  *pgxpool.Pool
	clock *timeutil.Clock
}

func NewService(pool *pgxpool.Pool, clock *timeutil.Clock) *Service {
	return &Service{pool: pool, clock: clock}
}

func (s *Service) ListPending(ctx context.Context, caller *middleware.CallerIdentity, in *ListPendingApprovalsInput) (*UnifiedPendingApprovalsDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	filterType := ""
	leaveStatusFilter := "pending"
	var leaveTypeCandidates []string
	searchPattern := ""
	if in != nil {
		filterType = strings.ToLower(strings.TrimSpace(in.Type))
		if st := strings.ToLower(strings.TrimSpace(in.Status)); st != "" {
			leaveStatusFilter = st
		}
		leaveTypeCandidates = approvalLeaveTypeAliases(in.LeaveType)
		if q := strings.TrimSpace(in.Search); q != "" {
			searchPattern = "%" + escapeApprovalLikePattern(q) + "%"
		}
	}
	hasLeaveTypeFilter := len(leaveTypeCandidates) > 0
	if leaveTypeCandidates == nil {
		leaveTypeCandidates = []string{}
	}

	canApproveLeaves := caller.IsOrgAdmin || caller.HasPermission("leaves:approve", "leaves:override")
	hasLeaveOverride := caller.IsOrgAdmin || caller.HasPermission("leaves:override")
	canSeeBalanceDetails := caller.IsOrgAdmin || caller.HasPermission("leaves:records", "leaves:override")
	canApproveAtt := caller.IsOrgAdmin || caller.HasPermission("attendance:approve") ||
		(!strings.EqualFold(caller.Role, "employee") && caller.HasPermission("attendance:manage"))
	hasAttOrgScope := caller.IsOrgAdmin || caller.HasPermission("employees:manage") ||
		(!strings.EqualFold(caller.Role, "manager") && canApproveAtt)
	canApproveClaims := caller.IsOrgAdmin || caller.HasPermission("claims:approve")

	wantAll := filterType == "" || filterType == "all"
	year := s.clock.Now().Year()

	out := &UnifiedPendingApprovalsDto{
		Leaves:          []PendingLeaveItemDto{},
		Regularizations: []PendingRegularizationItemDto{},
		Outsite:         []PendingOutsiteItemDto{},
		Claims:          []PendingClaimItemDto{},
	}

	g, gctx := errgroup.WithContext(ctx)

	if canApproveLeaves && (wantAll || filterType == "leave") {
		g.Go(func() error {
			const sqlLeaves = `
				SELECT
					lr.id,
					lr.code,
					lr.version,
					u.id AS emp_id,
					u.name AS emp_name,
					u.employee_code,
					COALESCE(NULLIF(TRIM(u.department_name), ''), 'General'),
					u.avatar_url,
					lr.leave_type,
					to_char(lr.start_date, 'YYYY-MM-DD'),
					to_char(lr.end_date, 'YYYY-MM-DD'),
					COALESCE(lr.days_count, 0)::float8,
					lr.is_half_day,
					lr.half_day_period,
					lr.reason,
					lr.status,
					lr.approver_id,
					lr.applied_on,
					(
						SELECT GREATEST(0, COALESCE(lb.allocated_days, 0) + COALESCE(lb.carried_over_days, 0) - COALESCE(lb.used_days, 0) - COALESCE(lb.pending_days, 0))::float8
						FROM leave_balances lb
						WHERE lb.user_id = u.id
						  AND lb.year = $4
						  AND (
						      lower(lb.leave_type) = lower(lr.leave_type)
						      OR (lower(lr.leave_type) IN ('annual', 'earned') AND lower(lb.leave_type) IN ('annual', 'earned'))
						      OR (lower(lr.leave_type) IN ('sick', 'medical') AND lower(lb.leave_type) IN ('sick', 'medical'))
						      OR (lower(lr.leave_type) IN ('study', 'exam') AND lower(lb.leave_type) IN ('study', 'exam'))
						  )
						LIMIT 1
					) AS rem_balance
				FROM leave_requests lr
				INNER JOIN users u ON u.id = lr.user_id
				WHERE lr.org_id = $1
				  AND lr.user_id <> $2
				  AND ($3::boolean = true OR lr.approver_id = $2)
				  AND (
				      ($5::text = 'pending' AND lr.status IN ('pending_manager', 'pending_hr'))
				      OR ($5::text = 'approved' AND lr.status = 'approved')
				      OR ($5::text = 'rejected' AND lr.status IN ('rejected', 'cancelled'))
				      OR ($5::text = 'all' AND lr.status <> 'draft')
				  )
				  AND ($6::boolean = false OR lower(lr.leave_type) = ANY($7::text[]))
				  AND (
				      $8::text = ''
				      OR u.name ILIKE $8 ESCAPE '\'
				      OR COALESCE(u.employee_code, '') ILIKE $8 ESCAPE '\'
				      OR COALESCE(NULLIF(TRIM(u.department_name), ''), 'General') ILIKE $8 ESCAPE '\'
				      OR lr.code ILIKE $8 ESCAPE '\'
				      OR lr.leave_type ILIKE $8 ESCAPE '\'
				      OR COALESCE(lr.reason, '') ILIKE $8 ESCAPE '\'
				  )
				ORDER BY lr.applied_on DESC
				LIMIT 100;
			`
			rows, qErr := s.pool.Query(
				gctx,
				sqlLeaves,
				orgID,
				caller.UserID,
				hasLeaveOverride,
				year,
				leaveStatusFilter,
				hasLeaveTypeFilter,
				leaveTypeCandidates,
				searchPattern,
			)
			if qErr != nil {
				return qErr
			}
			defer rows.Close()

			list := make([]PendingLeaveItemDto, 0, 16)
			empUUIDSet := make(map[uuid.UUID]struct{})
			empUUIDs := make([]uuid.UUID, 0, 16)
			for rows.Next() {
				var item PendingLeaveItemDto
				var empID uuid.UUID
				var appUUID *uuid.UUID
				if scanErr := rows.Scan(
					&item.ID, &item.Code, &item.Version, &empID, &item.EmployeeName, &item.EmployeeCode,
					&item.DepartmentName, &item.AvatarURL, &item.LeaveType, &item.StartDate, &item.EndDate,
					&item.DaysCount, &item.IsHalfDay, &item.HalfDayPeriod, &item.Reason, &item.Status, &appUUID, &item.AppliedOn, &item.RemainingBalance,
				); scanErr != nil {
					return scanErr
				}
				item.EmployeeID = empID.String()
				item.Status = strings.ToLower(item.Status)
				if _, seen := empUUIDSet[empID]; !seen {
					empUUIDSet[empID] = struct{}{}
					empUUIDs = append(empUUIDs, empID)
				}
				if appUUID != nil {
					s := appUUID.String()
					item.ApproverID = &s
					item.CanDirectApprove = *appUUID == caller.UserID
				}
				item.IsEmergencyOverride = hasLeaveOverride && !item.CanDirectApprove
				list = append(list, item)
			}
			if err := rows.Err(); err != nil {
				return err
			}

			if canSeeBalanceDetails && len(empUUIDs) > 0 {
				const sqlBalances = `
					SELECT
						lb.user_id,
						u.gender,
						lb.leave_type,
						(COALESCE(lb.allocated_days, 0) + COALESCE(lb.carried_over_days, 0))::float8 AS total_allocated,
						COALESCE(lb.used_days, 0)::float8 AS used_days,
						COALESCE(lb.pending_days, 0)::float8 AS pending_days,
						GREATEST(0, COALESCE(lb.allocated_days, 0) + COALESCE(lb.carried_over_days, 0) - COALESCE(lb.used_days, 0) - COALESCE(lb.pending_days, 0))::float8 AS available_days
					FROM leave_balances lb
					INNER JOIN users u ON u.id = lb.user_id
					WHERE lb.user_id = ANY($1::uuid[])
					  AND lb.year = $2
					ORDER BY lb.leave_type ASC;
				`
				bRows, bErr := s.pool.Query(gctx, sqlBalances, empUUIDs, year)
				if bErr != nil {
					return fmt.Errorf("loading pending approval employee balances: %w", bErr)
				}
				defer bRows.Close()

				byUserAll := make(map[string][]LeaveQuotaSummaryDto, len(empUUIDs))
				byUserType := make(map[string]LeaveQuotaSummaryDto, len(empUUIDs)*4)
				for bRows.Next() {
					var uid uuid.UUID
					var gender *string
					var q LeaveQuotaSummaryDto
					if scanErr := bRows.Scan(&uid, &gender, &q.LeaveType, &q.AllocatedDays, &q.UsedDays, &q.PendingDays, &q.AvailableDays); scanErr != nil {
						return scanErr
					}
					if gender != nil {
						g := strings.ToLower(strings.TrimSpace(*gender))
						if (g == "male" && strings.EqualFold(q.LeaveType, "Maternity")) ||
							(g == "female" && strings.EqualFold(q.LeaveType, "Paternity")) {
							continue
						}
					}
					uidStr := uid.String()
					byUserAll[uidStr] = append(byUserAll[uidStr], q)
					byUserType[uidStr+":"+canonicalApprovalLeaveKey(q.LeaveType)] = q
				}
				if err := bRows.Err(); err != nil {
					return err
				}

				for i := range list {
					uidStr := list[i].EmployeeID
					list[i].EmployeeBalances = byUserAll[uidStr]
					if matched, ok := byUserType[uidStr+":"+canonicalApprovalLeaveKey(list[i].LeaveType)]; ok {
						alloc := matched.AllocatedDays
						used := matched.UsedDays
						avail := matched.AvailableDays
						list[i].AllocatedDays = &alloc
						list[i].UsedDays = &used
						list[i].RemainingBalance = &avail
					}
				}
			}

			out.Leaves = list
			return nil
		})
	}

	if canApproveAtt && (wantAll || filterType == "regularization") {
		g.Go(func() error {
			var mgrScope *uuid.UUID
			if !hasAttOrgScope {
				mgrScope = &caller.UserID
			}
			const sqlReg = `
				SELECT
					reg.id,
					u.id,
					u.name,
					u.employee_code,
					COALESCE(NULLIF(TRIM(u.department_name), ''), 'General'),
					to_char(reg.date, 'YYYY-MM-DD'),
					reg.requested_clock_in,
					reg.requested_clock_out,
					reg.reason,
					reg.created_at
				FROM attendance_regularizations reg
				INNER JOIN users u ON u.id = reg.user_id
				WHERE reg.org_id = $1
				  AND reg.status = 'pending'
				  AND reg.user_id <> $2
				  AND ($3::uuid IS NULL OR u.manager_id = $3::uuid)
				ORDER BY reg.created_at DESC
				LIMIT 100;
			`
			rows, qErr := s.pool.Query(gctx, sqlReg, orgID, caller.UserID, mgrScope)
			if qErr != nil {
				return qErr
			}
			defer rows.Close()

			list := make([]PendingRegularizationItemDto, 0, 16)
			for rows.Next() {
				var item PendingRegularizationItemDto
				var cIn, cOut pgtype.Time
				if scanErr := rows.Scan(
					&item.ID, &item.EmployeeID, &item.EmployeeName, &item.EmployeeCode,
					&item.DepartmentName, &item.Date, &cIn, &cOut, &item.Reason, &item.CreatedAt,
				); scanErr != nil {
					return scanErr
				}
				item.RequestedClockIn = pgTimeHHMMPtr(cIn)
				item.RequestedClockOut = pgTimeHHMMPtr(cOut)
				list = append(list, item)
			}
			out.Regularizations = list
			return rows.Err()
		})
	}

	if canApproveAtt && (wantAll || filterType == "outsite") {
		g.Go(func() error {
			var mgrScope *uuid.UUID
			if !hasAttOrgScope {
				mgrScope = &caller.UserID
			}
			const sqlOutsite = `
				SELECT
					ar.id,
					u.id,
					u.name,
					u.employee_code,
					COALESCE(NULLIF(TRIM(u.department_name), ''), 'General'),
					to_char(ar.date, 'YYYY-MM-DD'),
					ar.clock_in_time,
					ar.clock_out_time,
					ar.latitude::float8,
					ar.longitude::float8,
					ar.location_name,
					ar.note
				FROM attendance_records ar
				INNER JOIN users u ON u.id = ar.user_id
				WHERE ar.org_id = $1
				  AND ar.status = 'remote'
				  AND ar.approval_status = 'pending'
				  AND ar.user_id <> $2
				  AND ($3::uuid IS NULL OR u.manager_id = $3::uuid)
				ORDER BY ar.date DESC
				LIMIT 100;
			`
			rows, qErr := s.pool.Query(gctx, sqlOutsite, orgID, caller.UserID, mgrScope)
			if qErr != nil {
				return qErr
			}
			defer rows.Close()

			list := make([]PendingOutsiteItemDto, 0, 16)
			for rows.Next() {
				var item PendingOutsiteItemDto
				var cIn, cOut pgtype.Time
				if scanErr := rows.Scan(
					&item.ID, &item.EmployeeID, &item.EmployeeName, &item.EmployeeCode,
					&item.DepartmentName, &item.Date, &cIn, &cOut, &item.Latitude, &item.Longitude,
					&item.LocationName, &item.Note,
				); scanErr != nil {
					return scanErr
				}
				item.ClockInTime = pgTimeHHMMPtr(cIn)
				item.ClockOutTime = pgTimeHHMMPtr(cOut)
				list = append(list, item)
			}
			out.Outsite = list
			return rows.Err()
		})
	}

	if canApproveClaims && (wantAll || filterType == "claim") {
		g.Go(func() error {
			var mgrScope *uuid.UUID
			if strings.EqualFold(caller.Role, "manager") && !caller.IsOrgAdmin && !caller.HasPermission("payroll:process", "employees:manage") {
				mgrScope = &caller.UserID
			}
			const sqlClaims = `
				SELECT
					ec.id,
					u.id,
					u.name,
					u.employee_code,
					COALESCE(NULLIF(TRIM(u.department_name), ''), 'General'),
					ec.title,
					ec.category,
					COALESCE(ec.amount, 0)::float8,
					ec.currency,
					to_char(ec.expense_date, 'YYYY-MM-DD'),
					ec.receipt_url,
					ec.notes,
					ec.created_at
				FROM expense_claims ec
				INNER JOIN users u ON u.id = ec.user_id
				WHERE ec.org_id = $1
				  AND ec.status = 'Submitted'
				  AND ec.user_id <> $2
				  AND ($3::uuid IS NULL OR u.manager_id = $3::uuid)
				ORDER BY ec.created_at DESC
				LIMIT 100;
			`
			rows, qErr := s.pool.Query(gctx, sqlClaims, orgID, caller.UserID, mgrScope)
			if qErr != nil {
				return qErr
			}
			defer rows.Close()

			list := make([]PendingClaimItemDto, 0, 16)
			for rows.Next() {
				var item PendingClaimItemDto
				if scanErr := rows.Scan(
					&item.ID, &item.EmployeeID, &item.EmployeeName, &item.EmployeeCode,
					&item.DepartmentName, &item.Title, &item.Category, &item.Amount, &item.Currency,
					&item.ExpenseDate, &item.ReceiptURL, &item.Notes, &item.CreatedAt,
				); scanErr != nil {
					return scanErr
				}
				list = append(list, item)
			}
			out.Claims = list
			return rows.Err()
		})
	}

	if err := g.Wait(); err != nil {
		return nil, fmt.Errorf("loading unified pending approvals: %w", err)
	}

	out.Counts = PendingCountsDto{
		Leave:          len(out.Leaves),
		Regularization: len(out.Regularizations),
		Outsite:        len(out.Outsite),
		Claim:          len(out.Claims),
	}
	out.Counts.Total = out.Counts.Leave + out.Counts.Regularization + out.Counts.Outsite + out.Counts.Claim

	return out, nil
}

func pgTimeHHMMPtr(t pgtype.Time) *string {
	if !t.Valid {
		return nil
	}
	totalSec := t.Microseconds / 1_000_000
	s := fmt.Sprintf("%02d:%02d", (totalSec/3600)%24, (totalSec%3600)/60)
	return &s
}

type Handler struct {
	svc   *Service
	guard *middleware.Guard
}

func NewHandler(svc *Service, guard *middleware.Guard) *Handler {
	return &Handler{svc: svc, guard: guard}
}

func (h *Handler) RegisterRoutes(api huma.API) {
	sec := []map[string][]string{{"bearerAuth": {}}}
	approveRoles := []string{"admin", "hr", "manager", "payroll", "finance", "c_level"}

	huma.Register(api, huma.Operation{
		OperationID: "listUnifiedPendingApprovals",
		Method:      http.MethodGet,
		Path:        "/api/v1/approvals/pending",
		Summary:     "Unified 4-in-1 pending approvals inbox (leaves, regularizations, outsite punches, and claims)",
		Tags:        []string{"Approvals"},
		Security:    sec,
	}, func(ctx context.Context, input *ListPendingApprovalsInput) (*ListPendingApprovalsOutput, error) {
		caller, err := h.guard.Authorize(ctx, approveRoles, []string{
			"leaves:approve", "leaves:override", "attendance:approve", "claims:approve",
		})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListPending(ctx, caller, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListPendingApprovalsOutput{Body: httpx.Response[UnifiedPendingApprovalsDto]{Data: *res}}, nil
	})
}
