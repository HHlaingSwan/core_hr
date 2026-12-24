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
	hasOrgView := hasOverride || caller.HasPermission("leaves:approve", "audit:view")

	if !isSelf && !isDirectApprover && !hasOrgView {
		return nil, httpx.Forbidden("You do not have permission to view this leave request")
	}

	auditRows, err := s.queries.ListLeaveRequestAuditTrail(ctx, requestID)
	if err != nil {
		return nil, fmt.Errorf("loading leave audit trail: %w", err)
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
		AuditTrail:          trail,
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

func calculateWorkingDays(start, end time.Time, _ map[string]struct{}) int {
	days := 0
	for cur := start; !cur.After(end); cur = cur.AddDate(0, 0, 1) {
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
