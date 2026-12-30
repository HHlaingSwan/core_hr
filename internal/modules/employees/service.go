package employees

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
	"golang.org/x/sync/errgroup"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/modules/auth"
	"github.com/HHlaingSwan/core_hr/internal/modules/organization"
	"github.com/HHlaingSwan/core_hr/internal/platform/cache"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

const tempPasswordAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"

var allowedLeaveTypes = map[string]string{
	"casual":        "Casual",
	"sick":          "Medical",
	"medical":       "Medical",
	"annual":        "Annual",
	"earned":        "Annual",
	"maternity":     "Maternity",
	"paternity":     "Paternity",
	"unpaid":        "Unpaid",
	"compassionate": "Compassionate",
	"study":         "Exam",
	"exam":          "Exam",
}

type Service struct {
	pool    *pgxpool.Pool
	queries *sqlc.Queries
	cache   *cache.Store
	guard   *middleware.Guard
	clock   *timeutil.Clock
}

func NewService(
	pool *pgxpool.Pool,
	queries *sqlc.Queries,
	cacheStore *cache.Store,
	guard *middleware.Guard,
	clock *timeutil.Clock,
) *Service {
	return &Service{
		pool:    pool,
		queries: queries,
		cache:   cacheStore,
		guard:   guard,
		clock:   clock,
	}
}

func (s *Service) invalidateOrgAndUser(ctx context.Context, orgID uuid.UUID, userID string) {
	if s.cache != nil {
		s.cache.Delete(ctx, organization.OrgTreeCacheKey(orgID))
		if userID != "" {
			s.cache.Delete(ctx, "omni:leaves:balances:"+userID)
		}
	}
	if s.guard != nil && userID != "" {
		s.guard.InvalidateUserPermissions(ctx, userID)
	}
}

// hasOrgWideEmployeeScope fixes the v1.0.0 bug where non-existent "employees:view_all" locked out Director & Finance.
func hasOrgWideEmployeeScope(caller *middleware.CallerIdentity) bool {
	if caller.IsOrgAdmin || caller.HasPermission("employees:manage") {
		return true
	}
	if !caller.HasPermission("employees:view") {
		return false
	}
	switch strings.ToLower(caller.Role) {
	case "org_admin", "admin", "hr", "director", "c_level", "payroll", "finance":
		return true
	default:
		// Custom non-manager roles granted employees:view can view the employee list;
		// line managers without employees:manage are scoped to their direct reports.
		return !strings.EqualFold(caller.Role, "manager")
	}
}

type scannedEmployeeRow struct {
	ID               uuid.UUID
	EmployeeCode     string
	Name             string
	Email            string
	Phone            *string
	AvatarURL        *string
	Role             string
	RoleID           *uuid.UUID
	IsOrgAdmin       bool
	DepartmentID     *uuid.UUID
	DepartmentName   *string
	BranchID         *uuid.UUID
	BranchName       *string
	Designation      *string
	OrgRank          *int32
	ManagerID        *uuid.UUID
	ManagerName      *string
	EmploymentType   *string
	EmploymentStatus string
	StartDate        pgtype.Date
	Active           bool
	Version          int32
	CreatedAt        time.Time
}

func (s *Service) queryFilteredEmployees(
	ctx context.Context,
	orgID uuid.UUID,
	managerScope *uuid.UUID,
	departmentID, branchID, roleFilter, activeFilter, search string,
	limit, offset int,
) ([]scannedEmployeeRow, int, error) {
	var conds []string
	var args []any
	addArg := func(v any) string {
		args = append(args, v)
		return fmt.Sprintf("$%d", len(args))
	}

	conds = append(conds, fmt.Sprintf("u.org_id = %s", addArg(orgID)))
	conds = append(conds, "u.is_org_admin = false")
	conds = append(conds, "lower(u.role) <> 'org_admin'")

	if managerScope != nil {
		conds = append(conds, fmt.Sprintf("u.manager_id = %s", addArg(*managerScope)))
	}
	if departmentID != "" {
		deptUUID, err := uuid.Parse(departmentID)
		if err != nil {
			return nil, 0, httpx.ValidationError("departmentId must be a valid UUID")
		}
		conds = append(conds, fmt.Sprintf("u.department_id = %s", addArg(deptUUID)))
	}
	if branchID != "" {
		branchUUID, err := uuid.Parse(branchID)
		if err != nil {
			return nil, 0, httpx.ValidationError("branchId must be a valid UUID")
		}
		conds = append(conds, fmt.Sprintf("u.branch_id = %s", addArg(branchUUID)))
	}
	if strings.TrimSpace(roleFilter) != "" {
		conds = append(conds, fmt.Sprintf("lower(u.role) = %s", addArg(strings.ToLower(strings.TrimSpace(roleFilter)))))
	}
	if activeFilter == "true" {
		conds = append(conds, "u.active = true")
	} else if activeFilter == "false" {
		conds = append(conds, "u.active = false")
	}
	if trimmedSearch := strings.TrimSpace(search); trimmedSearch != "" {
		pattern := "%" + trimmedSearch + "%"
		ph := addArg(pattern)
		conds = append(conds, fmt.Sprintf("(u.name ILIKE %s OR u.email ILIKE %s OR u.employee_code ILIKE %s OR COALESCE(u.designation, '') ILIKE %s)", ph, ph, ph, ph))
	}

	whereSQL := strings.Join(conds, " AND ")

	g, gctx := errgroup.WithContext(ctx)
	var total int
	var list []scannedEmployeeRow

	countArgs := slices.Clone(args)
	g.Go(func() error {
		countSQL := "SELECT COUNT(*)::int FROM users u WHERE " + whereSQL
		return s.pool.QueryRow(gctx, countSQL, countArgs...).Scan(&total)
	})

	g.Go(func() error {
		listArgs := slices.Clone(args)
		limPH := fmt.Sprintf("$%d", len(listArgs)+1)
		offPH := fmt.Sprintf("$%d", len(listArgs)+2)
		listArgs = append(listArgs, limit, offset)

		querySQL := `
			SELECT
				u.id,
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
				u.active,
				u.version,
				u.created_at
			FROM users u
			LEFT JOIN office_locations o ON u.branch_id = o.id
			WHERE ` + whereSQL + `
			ORDER BY u.employee_code ASC
			LIMIT ` + limPH + ` OFFSET ` + offPH

		rows, err := s.pool.Query(gctx, querySQL, listArgs...)
		if err != nil {
			return err
		}
		defer rows.Close()

		list = make([]scannedEmployeeRow, 0, limit)
		for rows.Next() {
			var r scannedEmployeeRow
			if err := rows.Scan(
				&r.ID,
				&r.EmployeeCode,
				&r.Name,
				&r.Email,
				&r.Phone,
				&r.AvatarURL,
				&r.Role,
				&r.RoleID,
				&r.IsOrgAdmin,
				&r.DepartmentID,
				&r.DepartmentName,
				&r.BranchID,
				&r.BranchName,
				&r.Designation,
				&r.OrgRank,
				&r.ManagerID,
				&r.ManagerName,
				&r.EmploymentType,
				&r.EmploymentStatus,
				&r.StartDate,
				&r.Active,
				&r.Version,
				&r.CreatedAt,
			); err != nil {
				return err
			}
			list = append(list, r)
		}
		return rows.Err()
	})

	if err := g.Wait(); err != nil {
		return nil, 0, fmt.Errorf("querying employees list: %w", err)
	}
	return list, total, nil
}

func (s *Service) ListEmployees(ctx context.Context, caller *middleware.CallerIdentity, in ListEmployeesInput) (*httpx.PageResponse[EmployeeSummaryDto], error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	var mgrScope *uuid.UUID
	if !hasOrgWideEmployeeScope(caller) {
		mgrScope = &caller.UserID
	}

	rows, total, err := s.queryFilteredEmployees(
		ctx,
		orgID,
		mgrScope,
		in.DepartmentID,
		in.BranchID,
		in.Role,
		in.Active,
		in.Search,
		in.Limit,
		in.Offset,
	)
	if err != nil {
		return nil, err
	}

	empUUIDs := make([]uuid.UUID, 0, len(rows))
	for _, r := range rows {
		empUUIDs = append(empUUIDs, r.ID)
	}

	rolesByUser := make(map[uuid.UUID][]sqlc.ListAssignedRolesForUsersRow, len(rows))
	if len(empUUIDs) > 0 {
		assigned, err := s.queries.ListAssignedRolesForUsers(ctx, empUUIDs)
		if err != nil {
			return nil, fmt.Errorf("loading assigned user roles: %w", err)
		}
		for _, a := range assigned {
			rolesByUser[a.UserID] = append(rolesByUser[a.UserID], a)
		}
	}

	items := make([]EmployeeSummaryDto, 0, len(rows))
	for _, r := range rows {
		assigned := rolesByUser[r.ID]
		roleRefs := make([]RoleRefDto, 0, len(assigned))
		roleIDs := make([]string, 0, max(len(assigned), 1))
		var minRank *int32

		for _, ar := range assigned {
			idStr := ar.RoleID.String()
			roleIDs = append(roleIDs, idStr)
			roleRefs = append(roleRefs, RoleRefDto{ID: idStr, Name: ar.RoleName})
			if minRank == nil || ar.RankLevel < *minRank {
				rk := ar.RankLevel
				minRank = &rk
			}
		}
		if len(roleIDs) == 0 && r.RoleID != nil {
			roleIDs = append(roleIDs, r.RoleID.String())
		}

		var primaryRoleID *string
		if len(roleIDs) > 0 {
			r0 := roleIDs[0]
			primaryRoleID = &r0
		}
		rankLevel := minRank
		if r.OrgRank != nil {
			or := *r.OrgRank
			rankLevel = &or
		}

		items = append(items, EmployeeSummaryDto{
			ID:               r.ID.String(),
			EmployeeCode:     r.EmployeeCode,
			Name:             r.Name,
			Email:            r.Email,
			Phone:            r.Phone,
			AvatarURL:        r.AvatarURL,
			Role:             auth.NormalizeRole(r.Role, r.IsOrgAdmin),
			RoleID:           primaryRoleID,
			RoleIDs:          roleIDs,
			Roles:            roleRefs,
			IsOrgAdmin:       r.IsOrgAdmin,
			DepartmentID:     uuidPtrStr(r.DepartmentID),
			DepartmentName:   r.DepartmentName,
			BranchID:         uuidPtrStr(r.BranchID),
			BranchName:       r.BranchName,
			Designation:      r.Designation,
			OrgRank:          r.OrgRank,
			RankLevel:        rankLevel,
			ManagerID:        uuidPtrStr(r.ManagerID),
			ManagerName:      r.ManagerName,
			EmploymentType:   r.EmploymentType,
			EmploymentStatus: r.EmploymentStatus,
			StartDate:        datePtrStr(r.StartDate),
			Active:           r.Active,
			Version:          r.Version,
			CreatedAt:        r.CreatedAt,
		})
	}

	return &httpx.PageResponse[EmployeeSummaryDto]{
		Data: items,
		Meta: httpx.PageMeta{
			Total:   total,
			Limit:   in.Limit,
			Offset:  in.Offset,
			HasMore: in.Offset+len(items) < total,
		},
	}, nil
}

func (s *Service) ListDirectory(ctx context.Context, caller *middleware.CallerIdentity, in ListDirectoryInput) (*httpx.PageResponse[EmployeeDirectoryCardDto], error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	rows, total, err := s.queryFilteredEmployees(
		ctx,
		orgID,
		nil,
		in.DepartmentID,
		in.BranchID,
		in.Role,
		"true",
		in.Search,
		in.Limit,
		in.Offset,
	)
	if err != nil {
		return nil, err
	}

	empUUIDs := make([]uuid.UUID, 0, len(rows))
	for _, r := range rows {
		empUUIDs = append(empUUIDs, r.ID)
	}

	canViewPresence := caller.IsOrgAdmin || (caller.HasPermission("attendance:view") && caller.HasPermission("leaves:view"))
	canViewOrgPresence := canViewPresence && (hasOrgWideEmployeeScope(caller) ||
		(caller.HasPermission("employees:view") && caller.HasPermission("attendance:approve") && caller.HasPermission("leaves:approve")))

	var visiblePresenceUUIDs []uuid.UUID
	visibleSet := make(map[uuid.UUID]struct{})
	if canViewPresence {
		for _, r := range rows {
			if canViewOrgPresence || (r.ManagerID != nil && *r.ManagerID == caller.UserID) || r.ID == caller.UserID {
				visiblePresenceUUIDs = append(visiblePresenceUUIDs, r.ID)
				visibleSet[r.ID] = struct{}{}
			}
		}
	}

	now := s.clock.Now()
	todayPg := pgtype.Date{
		Time:  time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC),
		Valid: true,
	}

	g, gctx := errgroup.WithContext(ctx)
	var (
		assignedRoles []sqlc.ListAssignedRolesForUsersRow
		dayAtt        []sqlc.ListTodayAttendanceForUsersRow
		dayLeaves     []sqlc.ListTodayApprovedLeavesForUsersRow
	)

	if len(empUUIDs) > 0 {
		g.Go(func() error {
			var err error
			assignedRoles, err = s.queries.ListAssignedRolesForUsers(gctx, empUUIDs)
			return err
		})
	}
	if len(visiblePresenceUUIDs) > 0 {
		g.Go(func() error {
			var err error
			dayAtt, err = s.queries.ListTodayAttendanceForUsers(gctx, sqlc.ListTodayAttendanceForUsersParams{
				OrgID:   &orgID,
				Today:   todayPg,
				UserIds: visiblePresenceUUIDs,
			})
			return err
		})
		g.Go(func() error {
			var err error
			dayLeaves, err = s.queries.ListTodayApprovedLeavesForUsers(gctx, sqlc.ListTodayApprovedLeavesForUsersParams{
				OrgID:   &orgID,
				Today:   todayPg,
				UserIds: visiblePresenceUUIDs,
			})
			return err
		})
	}
	if err := g.Wait(); err != nil {
		return nil, fmt.Errorf("hydrating directory presence: %w", err)
	}

	minRankByUser := make(map[uuid.UUID]int32, len(rows))
	for _, ar := range assignedRoles {
		if cur, exists := minRankByUser[ar.UserID]; !exists || ar.RankLevel < cur {
			minRankByUser[ar.UserID] = ar.RankLevel
		}
	}

	attByUser := make(map[uuid.UUID]DirectoryAttendancePresenceDto, len(dayAtt))
	for _, a := range dayAtt {
		attByUser[a.UserID] = DirectoryAttendancePresenceDto{
			Status:         a.Status,
			ApprovalStatus: a.ApprovalStatus,
			ClockInTime:    pgTimeToHHMM(a.ClockInTime),
			ClockOutTime:   pgTimeToHHMM(a.ClockOutTime),
		}
	}

	leaveByUser := make(map[uuid.UUID]DirectoryLeavePresenceDto, len(dayLeaves))
	for _, lv := range dayLeaves {
		endStr := ""
		if s := datePtrStr(lv.EndDate); s != nil {
			endStr = *s
		}
		leaveByUser[lv.UserID] = DirectoryLeavePresenceDto{
			LeaveType: lv.LeaveType,
			EndDate:   endStr,
		}
	}

	cards := make([]EmployeeDirectoryCardDto, 0, len(rows))
	for _, r := range rows {
		var rankLevel *int32
		if r.OrgRank != nil {
			or := *r.OrgRank
			rankLevel = &or
		} else if rk, ok := minRankByUser[r.ID]; ok {
			rkCopy := rk
			rankLevel = &rkCopy
		}

		var presence *DirectoryTodayPresenceDto
		if _, ok := visibleSet[r.ID]; ok {
			p := &DirectoryTodayPresenceDto{}
			if att, hasAtt := attByUser[r.ID]; hasAtt {
				attCopy := att
				p.Attendance = &attCopy
			}
			if lv, hasLv := leaveByUser[r.ID]; hasLv {
				lvCopy := lv
				p.ApprovedLeave = &lvCopy
			}
			presence = p
		}

		cards = append(cards, EmployeeDirectoryCardDto{
			ID:             r.ID.String(),
			EmployeeCode:   r.EmployeeCode,
			Name:           r.Name,
			Email:          r.Email,
			Phone:          r.Phone,
			AvatarURL:      r.AvatarURL,
			Role:           auth.NormalizeRole(r.Role, r.IsOrgAdmin),
			OrgRank:        r.OrgRank,
			RankLevel:      rankLevel,
			DepartmentID:   uuidPtrStr(r.DepartmentID),
			DepartmentName: r.DepartmentName,
			BranchID:       uuidPtrStr(r.BranchID),
			BranchName:     r.BranchName,
			Designation:    r.Designation,
			ManagerID:      uuidPtrStr(r.ManagerID),
			ManagerName:    r.ManagerName,
			Active:         r.Active,
			TodayPresence:  presence,
		})
	}

	return &httpx.PageResponse[EmployeeDirectoryCardDto]{
		Data: cards,
		Meta: httpx.PageMeta{
			Total:   total,
			Limit:   in.Limit,
			Offset:  in.Offset,
			HasMore: in.Offset+len(cards) < total,
		},
	}, nil
}

func (s *Service) GetEmployee(ctx context.Context, caller *middleware.CallerIdentity, targetID uuid.UUID) (*EmployeeDetailDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	emp, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{
		ID:    targetID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, fmt.Errorf("loading employee detail: %w", err)
	}

	isSelf := emp.ID == caller.UserID
	isDirectReport := emp.ManagerID != nil && *emp.ManagerID == caller.UserID
	if !isSelf && !isDirectReport && !hasOrgWideEmployeeScope(caller) {
		return nil, httpx.Forbidden("You do not have permission to view this employee profile")
	}

	return s.hydrateEmployeeDetail(ctx, emp)
}

func (s *Service) hydrateEmployeeDetail(ctx context.Context, emp sqlc.GetEmployeeByIDRow) (*EmployeeDetailDto, error) {
	assigned, err := s.queries.ListAssignedRolesForUsers(ctx, []uuid.UUID{emp.ID})
	if err != nil {
		return nil, err
	}

	roleRefs := make([]RoleRefDto, 0, len(assigned))
	roleUUIDs := make([]uuid.UUID, 0, max(len(assigned), 1))
	roleIDStrs := make([]string, 0, max(len(assigned), 1))
	var minRank *int32

	for _, ar := range assigned {
		idStr := ar.RoleID.String()
		roleUUIDs = append(roleUUIDs, ar.RoleID)
		roleIDStrs = append(roleIDStrs, idStr)
		roleRefs = append(roleRefs, RoleRefDto{ID: idStr, Name: ar.RoleName})
		if minRank == nil || ar.RankLevel < *minRank {
			rk := ar.RankLevel
			minRank = &rk
		}
	}
	if len(roleUUIDs) == 0 && emp.RoleID != nil {
		roleUUIDs = append(roleUUIDs, *emp.RoleID)
		roleIDStrs = append(roleIDStrs, emp.RoleID.String())
	}

	var perms []string
	if len(roleUUIDs) > 0 {
		perms, err = s.queries.ListPermissionsForRoleIDs(ctx, roleUUIDs)
		if err != nil {
			return nil, err
		}
	}
	if perms == nil {
		perms = []string{}
	}

	var primaryRoleID *string
	if len(roleIDStrs) > 0 {
		r0 := roleIDStrs[0]
		primaryRoleID = &r0
	}
	rankLevel := minRank
	if emp.OrgRank != nil {
		or := *emp.OrgRank
		rankLevel = &or
	}

	return &EmployeeDetailDto{
		ID:                           emp.ID.String(),
		EmployeeCode:                 emp.EmployeeCode,
		Name:                         emp.Name,
		Email:                        emp.Email,
		Phone:                        emp.Phone,
		AvatarURL:                    emp.AvatarUrl,
		Role:                         auth.NormalizeRole(emp.Role, emp.IsOrgAdmin),
		RoleID:                       primaryRoleID,
		RoleIDs:                      roleIDStrs,
		Roles:                        roleRefs,
		Permissions:                  auth.EncodePermissions(perms),
		IsOrgAdmin:                   emp.IsOrgAdmin,
		DepartmentID:                 uuidPtrStr(emp.DepartmentID),
		DepartmentName:               emp.DepartmentName,
		BranchID:                     uuidPtrStr(emp.BranchID),
		BranchName:                   emp.BranchName,
		Designation:                  emp.Designation,
		OrgRank:                      emp.OrgRank,
		RankLevel:                    rankLevel,
		ManagerID:                    uuidPtrStr(emp.ManagerID),
		ManagerName:                  emp.ManagerName,
		EmploymentType:               emp.EmploymentType,
		EmploymentStatus:             emp.EmploymentStatus,
		StartDate:                    datePtrStr(emp.StartDate),
		ProbationEndDate:             datePtrStr(emp.ProbationEndDate),
		DateOfBirth:                  datePtrStr(emp.DateOfBirth),
		Gender:                       emp.Gender,
		MaritalStatus:                emp.MaritalStatus,
		PersonalEmail:                emp.PersonalEmail,
		CurrentAddress:               emp.CurrentAddress,
		EmergencyContactName:         emp.EmergencyContactName,
		EmergencyContactRelationship: emp.EmergencyContactRelationship,
		EmergencyContactPhone:        emp.EmergencyContactPhone,
		NRCNumber:                    emp.NrcNumber,
		SSBNumber:                    emp.SsbNumber,
		Active:                       emp.Active,
		MustChangePassword:           emp.MustChangePassword,
		Version:                      emp.Version,
		CreatedAt:                    emp.CreatedAt,
	}, nil
}

func sanitizeAssignableBaseRole(raw string) (string, error) {
	r := strings.ToLower(strings.TrimSpace(raw))
	if r == "" {
		return "employee", nil
	}
	if r == "superadmin" || r == "org_admin" {
		return "", httpx.Forbidden("Cannot assign privileged platform or organization owner role to an employee")
	}
	switch r {
	case "employee", "manager", "hr", "payroll", "finance", "admin", "director", "c_level":
		if r == "finance" {
			return "payroll", nil
		}
		return r, nil
	default:
		return "", httpx.ValidationError(fmt.Sprintf("Invalid employee role '%s'", raw))
	}
}

func (s *Service) validateManagerGraph(ctx context.Context, orgID uuid.UUID, selfID *uuid.UUID, managerID uuid.UUID) (string, error) {
	if selfID != nil && *selfID == managerID {
		return "", httpx.ValidationError("An employee cannot report to themselves")
	}

	graph, err := s.queries.ListOrgManagerGraph(ctx, &orgID)
	if err != nil {
		return "", fmt.Errorf("loading reporting graph: %w", err)
	}

	byID := make(map[uuid.UUID]sqlc.ListOrgManagerGraphRow, len(graph))
	for _, u := range graph {
		byID[u.ID] = u
	}

	mgr, ok := byID[managerID]
	if !ok {
		return "", httpx.BadRequest("INVALID_MANAGER", "Selected manager does not belong to your organization")
	}
	if !mgr.Active {
		return "", httpx.BadRequest("INACTIVE_MANAGER", "Selected manager account is inactive")
	}

	if selfID != nil {
		visited := map[uuid.UUID]struct{}{*selfID: {}}
		curr := &mgr.ID
		for curr != nil {
			if _, seen := visited[*curr]; seen {
				return "", httpx.BadRequest("REPORTING_CYCLE", "Cannot assign manager: this would create a circular reporting loop")
			}
			visited[*curr] = struct{}{}
			nextNode, exists := byID[*curr]
			if !exists {
				break
			}
			curr = nextNode.ManagerID
		}
	}

	return mgr.Name, nil
}

func (s *Service) resolveOrgRoleUUIDs(ctx context.Context, orgID uuid.UUID, roleIDs []string, fallbackRoleID *string) ([]sqlc.ListValidOrgRolesByIDsRow, error) {
	raw := slices.Clone(roleIDs)
	if len(raw) == 0 && fallbackRoleID != nil && strings.TrimSpace(*fallbackRoleID) != "" {
		raw = []string{strings.TrimSpace(*fallbackRoleID)}
	}
	if len(raw) == 0 {
		return nil, nil
	}

	seen := make(map[uuid.UUID]struct{}, len(raw))
	parsed := make([]uuid.UUID, 0, len(raw))
	for _, idStr := range raw {
		trimmed := strings.TrimSpace(idStr)
		if trimmed == "" {
			continue
		}
		u, err := uuid.Parse(trimmed)
		if err != nil {
			return nil, httpx.ValidationError("Invalid role UUID: " + trimmed)
		}
		if _, dup := seen[u]; !dup {
			seen[u] = struct{}{}
			parsed = append(parsed, u)
		}
	}
	if len(parsed) == 0 {
		return nil, nil
	}

	valid, err := s.queries.ListValidOrgRolesByIDs(ctx, sqlc.ListValidOrgRolesByIDsParams{
		OrgID:   &orgID,
		RoleIds: parsed,
	})
	if err != nil {
		return nil, err
	}
	if len(valid) != len(parsed) {
		return nil, httpx.BadRequest("INVALID_ROLE_ORG", "One or more selected roles do not belong to your organization")
	}
	return valid, nil
}

func (s *Service) CreateEmployee(ctx context.Context, orgID uuid.UUID, in CreateEmployeeBody) (*ProvisionedEmployeeResult, error) {
	name := strings.TrimSpace(in.Name)
	email := strings.ToLower(strings.TrimSpace(in.Email))
	empCode := strings.TrimSpace(in.EmployeeCode)
	if name == "" || email == "" || empCode == "" {
		return nil, httpx.ValidationError("name, email, and employeeCode are required")
	}

	cleanRole, err := sanitizeAssignableBaseRole(in.Role)
	if err != nil {
		return nil, err
	}

	seatStatus, err := s.queries.GetOrgEmployeeSeatStatus(ctx, orgID)
	if err != nil {
		return nil, fmt.Errorf("checking organization seat quota: %w", err)
	}
	if seatStatus.ActiveEmployees >= seatStatus.MaxEmployees {
		return nil, httpx.Conflict("SEAT_QUOTA_EXCEEDED", fmt.Sprintf("Organization plan seat limit (%d employees) has been reached", seatStatus.MaxEmployees))
	}

	emailExists, err := s.queries.CheckUserEmailExists(ctx, email)
	if err != nil {
		return nil, err
	}
	if emailExists {
		return nil, httpx.Conflict("EMAIL_ALREADY_EXISTS", "An employee with this email already exists")
	}

	branchUUID, err := uuid.Parse(in.BranchID)
	if err != nil {
		return nil, httpx.ValidationError("Invalid branchId")
	}
	deptUUID, err := uuid.Parse(in.DepartmentID)
	if err != nil {
		return nil, httpx.ValidationError("Invalid departmentId")
	}
	shiftUUID, err := uuid.Parse(in.ShiftID)
	if err != nil {
		return nil, httpx.ValidationError("Invalid shiftId")
	}

	if _, err := s.queries.GetBranchByID(ctx, sqlc.GetBranchByIDParams{ID: branchUUID, OrgID: &orgID}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.BadRequest("INVALID_BRANCH", "Selected office location does not belong to your organization")
		}
		return nil, err
	}

	dept, err := s.queries.GetDepartmentByID(ctx, sqlc.GetDepartmentByIDParams{ID: deptUUID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.BadRequest("INVALID_DEPARTMENT", "Selected department does not belong to your organization")
		}
		return nil, err
	}

	if _, err := s.queries.ValidateOrgShift(ctx, sqlc.ValidateOrgShiftParams{ID: shiftUUID, OrgID: &orgID}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.BadRequest("INVALID_SHIFT", "Selected shift does not belong to your organization")
		}
		return nil, err
	}

	var mgrUUID *uuid.UUID
	var mgrName *string
	if in.ManagerID != nil && strings.TrimSpace(*in.ManagerID) != "" {
		parsedMgr, err := uuid.Parse(strings.TrimSpace(*in.ManagerID))
		if err != nil {
			return nil, httpx.ValidationError("Invalid managerId")
		}
		resolvedMgrName, err := s.validateManagerGraph(ctx, orgID, nil, parsedMgr)
		if err != nil {
			return nil, err
		}
		mgrUUID = &parsedMgr
		mgrName = &resolvedMgrName
	}

	validRoles, err := s.resolveOrgRoleUUIDs(ctx, orgID, in.RoleIDs, in.RoleID)
	if err != nil {
		return nil, err
	}
	var primaryRoleUUID *uuid.UUID
	var primaryRoleName string
	if len(validRoles) > 0 {
		r0 := validRoles[0].ID
		primaryRoleUUID = &r0
		primaryRoleName = validRoles[0].Name
	}

	tempPw := ""
	if in.InitialPassword != nil && strings.TrimSpace(*in.InitialPassword) != "" {
		tempPw = strings.TrimSpace(*in.InitialPassword)
	} else {
		tempPw, err = generateTempPassword()
		if err != nil {
			return nil, err
		}
	}

	pwHashBytes, err := bcrypt.GenerateFromPassword([]byte(tempPw), bcrypt.DefaultCost)
	if err != nil {
		return nil, fmt.Errorf("hashing initial password: %w", err)
	}

	startDatePg, err := parseOptionalDate(in.StartDate, s.clock.Now())
	if err != nil {
		return nil, err
	}
	probDatePg, err := parseNullableDate(in.ProbationEndDate)
	if err != nil {
		return nil, err
	}
	dobPg, err := parseNullableDate(in.DateOfBirth)
	if err != nil {
		return nil, err
	}

	desig := trimPtr(in.Designation)
	if desig == nil {
		d := primaryRoleName
		if d == "" {
			d = defaultDesignationForRole(cleanRole)
		}
		desig = &d
	}

	empType := strings.TrimSpace(in.EmploymentType)
	if empType == "" {
		empType = "Full-time"
	}
	empStatus := strings.TrimSpace(in.EmploymentStatus)
	if empStatus == "" {
		empStatus = "active"
	}
	isActive := empStatus == "active"

	baseSal := 0.0
	if in.BaseSalary != nil {
		baseSal = *in.BaseSalary
	}
	allowTotal, breakdownBytes := encodeAllowance(in.AllowanceBreakdown, in.Allowances)

	var createdID uuid.UUID
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)

		inserted, txErr := qtx.InsertEmployee(ctx, sqlc.InsertEmployeeParams{
			OrgID:                        &orgID,
			BranchID:                     &branchUUID,
			EmployeeCode:                 empCode,
			Name:                         name,
			Email:                        email,
			PasswordHash:                 string(pwHashBytes),
			TempPassword:                 nil, // Never persist plaintext password in DB
			Phone:                        trimPtr(in.Phone),
			AvatarUrl:                    trimPtr(in.AvatarURL),
			Role:                         cleanRole,
			RoleID:                       primaryRoleUUID,
			DepartmentID:                 &deptUUID,
			DepartmentName:               &dept.Name,
			Designation:                  desig,
			OrgRank:                      in.OrgRank,
			ManagerID:                    mgrUUID,
			ManagerName:                  mgrName,
			EmploymentType:               &empType,
			EmploymentStatus:             empStatus,
			StartDate:                    startDatePg,
			ProbationEndDate:             probDatePg,
			DateOfBirth:                  dobPg,
			Gender:                       trimPtr(in.Gender),
			MaritalStatus:                trimPtr(in.MaritalStatus),
			PersonalEmail:                trimPtr(in.PersonalEmail),
			CurrentAddress:               trimPtr(in.CurrentAddress),
			EmergencyContactName:         trimPtr(in.EmergencyContactName),
			EmergencyContactRelationship: trimPtr(in.EmergencyContactRelationship),
			EmergencyContactPhone:        trimPtr(in.EmergencyContactPhone),
			NrcNumber:                    trimPtr(in.NRCNumber),
			SsbNumber:                    trimPtr(in.SSBNumber),
			BankName:                     trimPtr(in.BankName),
			BankAccountHolderName:        trimPtr(in.BankAccountHolderName),
			BankAccountNumber:            trimPtr(in.BankAccountNumber),
			BaseSalary:                   floatToNumeric(baseSal, 2),
			Allowances:                   floatToNumeric(allowTotal, 2),
			AllowanceBreakdown:           breakdownBytes,
			Active:                       isActive,
		})
		if txErr != nil {
			return txErr
		}
		createdID = inserted.ID

		for _, vr := range validRoles {
			if txErr = qtx.InsertUserRole(ctx, sqlc.InsertUserRoleParams{
				UserID: inserted.ID,
				RoleID: vr.ID,
			}); txErr != nil {
				return txErr
			}
		}

		policies, txErr := qtx.ListOrgLeavePoliciesSimple(ctx, orgID)
		if txErr != nil {
			return txErr
		}
		year := int32(s.clock.Now().Year())
		for _, alloc := range resolveInitialLeaveEntitlements(policies) {
			if txErr = qtx.InsertLeaveBalance(ctx, sqlc.InsertLeaveBalanceParams{
				OrgID:         &orgID,
				UserID:        inserted.ID,
				LeaveType:     alloc.leaveType,
				Year:          year,
				AllocatedDays: floatToNumeric(alloc.days, 2),
			}); txErr != nil {
				return txErr
			}
		}

		return qtx.InsertShiftAssignment(ctx, sqlc.InsertShiftAssignmentParams{
			UserID:        inserted.ID,
			ShiftID:       shiftUUID,
			EffectiveFrom: startDatePg,
		})
	})
	if err != nil {
		return nil, err
	}

	s.invalidateOrgAndUser(ctx, orgID, createdID.String())

	fullRow, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: createdID, OrgID: &orgID})
	if err != nil {
		return nil, err
	}
	detail, err := s.hydrateEmployeeDetail(ctx, fullRow)
	if err != nil {
		return nil, err
	}

	return &ProvisionedEmployeeResult{
		Employee:          *detail,
		TemporaryPassword: tempPw,
	}, nil
}

func (s *Service) UpdateProfile(ctx context.Context, orgID, targetID uuid.UUID, in UpdateEmployeeProfileBody) (*EmployeeDetailDto, error) {
	existing, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{
		ID:    targetID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}

	if in.Version != nil && existing.Version != *in.Version {
		return nil, httpx.Conflict("VERSION_CONFLICT", "Employee record was modified by another user; please refresh and try again")
	}

	name := existing.Name
	if in.Name != nil && strings.TrimSpace(*in.Name) != "" {
		name = strings.TrimSpace(*in.Name)
	}
	email := existing.Email
	if in.Email != nil && strings.TrimSpace(*in.Email) != "" {
		email = strings.ToLower(strings.TrimSpace(*in.Email))
	}

	deptID := existing.DepartmentID
	deptName := existing.DepartmentName
	if in.DepartmentID != nil && strings.TrimSpace(*in.DepartmentID) != "" {
		parsedDept, err := uuid.Parse(strings.TrimSpace(*in.DepartmentID))
		if err != nil {
			return nil, httpx.ValidationError("Invalid departmentId")
		}
		deptRow, err := s.queries.GetDepartmentByID(ctx, sqlc.GetDepartmentByIDParams{ID: parsedDept, OrgID: &orgID})
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, httpx.BadRequest("INVALID_DEPARTMENT", "Selected department does not belong to your organization")
			}
			return nil, err
		}
		deptID = &deptRow.ID
		deptName = &deptRow.Name
	}

	branchID := existing.BranchID
	if in.BranchID != nil && strings.TrimSpace(*in.BranchID) != "" {
		parsedBranch, err := uuid.Parse(strings.TrimSpace(*in.BranchID))
		if err != nil {
			return nil, httpx.ValidationError("Invalid branchId")
		}
		if _, err := s.queries.GetBranchByID(ctx, sqlc.GetBranchByIDParams{ID: parsedBranch, OrgID: &orgID}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, httpx.BadRequest("INVALID_BRANCH", "Selected office location does not belong to your organization")
			}
			return nil, err
		}
		branchID = &parsedBranch
	}

	mgrID := existing.ManagerID
	mgrName := existing.ManagerName
	if in.ClearManager {
		mgrID = nil
		mgrName = nil
	} else if in.ManagerID != nil {
		trimmedMgr := strings.TrimSpace(*in.ManagerID)
		if trimmedMgr == "" {
			mgrID = nil
			mgrName = nil
		} else {
			parsedMgr, err := uuid.Parse(trimmedMgr)
			if err != nil {
				return nil, httpx.ValidationError("Invalid managerId")
			}
			resolvedName, err := s.validateManagerGraph(ctx, orgID, &targetID, parsedMgr)
			if err != nil {
				return nil, err
			}
			mgrID = &parsedMgr
			mgrName = &resolvedName
		}
	}

	orgRank := existing.OrgRank
	if in.ClearOrgRank {
		orgRank = nil
	} else if in.OrgRank != nil {
		orgRank = in.OrgRank
	}

	startDate := existing.StartDate
	if in.StartDate != nil {
		startDate, err = parseNullableDate(in.StartDate)
		if err != nil {
			return nil, err
		}
	}
	probDate := existing.ProbationEndDate
	if in.ProbationEndDate != nil {
		probDate, err = parseNullableDate(in.ProbationEndDate)
		if err != nil {
			return nil, err
		}
	}
	dob := existing.DateOfBirth
	if in.DateOfBirth != nil {
		dob, err = parseNullableDate(in.DateOfBirth)
		if err != nil {
			return nil, err
		}
	}

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		_, txErr := qtx.UpdateEmployeeProfile(ctx, sqlc.UpdateEmployeeProfileParams{
			ID:                           targetID,
			OrgID:                        &orgID,
			Name:                         name,
			Email:                        email,
			Phone:                        mergeOptionalStr(in.Phone, existing.Phone),
			AvatarUrl:                    mergeOptionalStr(in.AvatarURL, existing.AvatarUrl),
			DepartmentID:                 deptID,
			DepartmentName:               deptName,
			BranchID:                     branchID,
			Designation:                  mergeOptionalStr(in.Designation, existing.Designation),
			OrgRank:                      orgRank,
			ManagerID:                    mgrID,
			ManagerName:                  mgrName,
			EmploymentType:               mergeOptionalStr(in.EmploymentType, existing.EmploymentType),
			StartDate:                    startDate,
			ProbationEndDate:             probDate,
			DateOfBirth:                  dob,
			Gender:                       mergeOptionalStr(in.Gender, existing.Gender),
			MaritalStatus:                mergeOptionalStr(in.MaritalStatus, existing.MaritalStatus),
			PersonalEmail:                mergeOptionalStr(in.PersonalEmail, existing.PersonalEmail),
			CurrentAddress:               mergeOptionalStr(in.CurrentAddress, existing.CurrentAddress),
			EmergencyContactName:         mergeOptionalStr(in.EmergencyContactName, existing.EmergencyContactName),
			EmergencyContactRelationship: mergeOptionalStr(in.EmergencyContactRelationship, existing.EmergencyContactRelationship),
			EmergencyContactPhone:        mergeOptionalStr(in.EmergencyContactPhone, existing.EmergencyContactPhone),
			NrcNumber:                    mergeOptionalStr(in.NRCNumber, existing.NrcNumber),
			SsbNumber:                    mergeOptionalStr(in.SSBNumber, existing.SsbNumber),
			ExpectedVersion:              in.Version,
		})
		if txErr != nil {
			if errors.Is(txErr, pgx.ErrNoRows) {
				return httpx.Conflict("VERSION_CONFLICT", "Employee record was modified by another user; please refresh and try again")
			}
			return txErr
		}

		if name != existing.Name {
			if txErr = qtx.SyncSubordinateManagerName(ctx, sqlc.SyncSubordinateManagerNameParams{
				OrgID:       &orgID,
				ManagerID:   &targetID,
				ManagerName: &name,
			}); txErr != nil {
				return txErr
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	s.invalidateOrgAndUser(ctx, orgID, targetID.String())

	refreshed, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		return nil, err
	}
	return s.hydrateEmployeeDetail(ctx, refreshed)
}

func (s *Service) GetCompensation(ctx context.Context, caller *middleware.CallerIdentity, targetID uuid.UUID) (*EmployeeCompensationDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	isSelf := caller.UserID == targetID
	if !isSelf && !caller.IsOrgAdmin && !caller.HasPermission("employees:salary:view", "payroll:process") {
		return nil, httpx.Forbidden("Access denied: requires 'employees:salary:view' permission")
	}

	emp, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}

	var breakdown *auth.AllowanceBreakdown
	if len(emp.AllowanceBreakdown) > 0 {
		var parsed auth.AllowanceBreakdown
		if json.Unmarshal(emp.AllowanceBreakdown, &parsed) == nil {
			breakdown = &parsed
		}
	}

	return &EmployeeCompensationDto{
		EmployeeID:            emp.ID.String(),
		Currency:              "MMK",
		BaseSalary:            emp.BaseSalary,
		Allowances:            emp.Allowances,
		AllowanceBreakdown:    breakdown,
		BankName:              emp.BankName,
		BankAccountHolderName: emp.BankAccountHolderName,
		BankAccountNumber:     emp.BankAccountNumber,
		Version:               emp.Version,
	}, nil
}

func (s *Service) UpdateCompensation(ctx context.Context, orgID, targetID uuid.UUID, in UpdateCompensationBody) (*EmployeeCompensationDto, error) {
	existing, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}

	allowTotal, breakdownBytes := encodeAllowance(in.AllowanceBreakdown, in.Allowances)
	if in.AllowanceBreakdown == nil && in.Allowances == nil {
		allowTotal = existing.Allowances
		breakdownBytes = existing.AllowanceBreakdown
	}

	updated, err := s.queries.UpdateEmployeeCompensation(ctx, sqlc.UpdateEmployeeCompensationParams{
		ID:                    targetID,
		OrgID:                 &orgID,
		BaseSalary:            floatToNumeric(in.BaseSalary, 2),
		Allowances:            floatToNumeric(allowTotal, 2),
		AllowanceBreakdown:    breakdownBytes,
		BankName:              mergeOptionalStr(in.BankName, existing.BankName),
		BankAccountHolderName: mergeOptionalStr(in.BankAccountHolderName, existing.BankAccountHolderName),
		BankAccountNumber:     mergeOptionalStr(in.BankAccountNumber, existing.BankAccountNumber),
		ExpectedVersion:       in.Version,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.Conflict("VERSION_CONFLICT", "Compensation record was modified concurrently; please refresh and retry")
		}
		return nil, err
	}

	var breakdown *auth.AllowanceBreakdown
	if len(updated.AllowanceBreakdown) > 0 {
		var parsed auth.AllowanceBreakdown
		if json.Unmarshal(updated.AllowanceBreakdown, &parsed) == nil {
			breakdown = &parsed
		}
	}

	return &EmployeeCompensationDto{
		EmployeeID:            updated.ID.String(),
		Currency:              "MMK",
		BaseSalary:            updated.BaseSalary,
		Allowances:            updated.Allowances,
		AllowanceBreakdown:    breakdown,
		BankName:              updated.BankName,
		BankAccountHolderName: updated.BankAccountHolderName,
		BankAccountNumber:     updated.BankAccountNumber,
		Version:               updated.Version,
	}, nil
}

func (s *Service) UpdateAccess(ctx context.Context, orgID, targetID uuid.UUID, in UpdateEmployeeAccessBody) (*EmployeeAccessResultDto, error) {
	existing, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}
	if existing.IsOrgAdmin {
		return nil, httpx.Forbidden("Organization administrator access cannot be downgraded via employee role assignment")
	}

	nextBaseRole := existing.Role
	if in.Role != nil {
		nextBaseRole, err = sanitizeAssignableBaseRole(*in.Role)
		if err != nil {
			return nil, err
		}
	}

	validRoles, err := s.resolveOrgRoleUUIDs(ctx, orgID, in.RoleIDs, nil)
	if err != nil {
		return nil, err
	}

	var primaryRoleID *uuid.UUID
	if len(validRoles) > 0 {
		r0 := validRoles[0].ID
		primaryRoleID = &r0
	}

	var updated sqlc.UpdateEmployeeAccessRoleRow
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		var txErr error
		updated, txErr = qtx.UpdateEmployeeAccessRole(ctx, sqlc.UpdateEmployeeAccessRoleParams{
			ID:     targetID,
			OrgID:  &orgID,
			Role:   nextBaseRole,
			RoleID: primaryRoleID,
		})
		if txErr != nil {
			return txErr
		}
		if txErr = qtx.DeleteUserRoles(ctx, targetID); txErr != nil {
			return txErr
		}
		for _, vr := range validRoles {
			if txErr = qtx.InsertUserRole(ctx, sqlc.InsertUserRoleParams{
				UserID: targetID,
				RoleID: vr.ID,
			}); txErr != nil {
				return txErr
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	s.invalidateOrgAndUser(ctx, orgID, targetID.String())

	roleUUIDs := make([]uuid.UUID, 0, len(validRoles))
	roleIDStrs := make([]string, 0, len(validRoles))
	roleRefs := make([]RoleRefDto, 0, len(validRoles))
	for _, vr := range validRoles {
		idStr := vr.ID.String()
		roleUUIDs = append(roleUUIDs, vr.ID)
		roleIDStrs = append(roleIDStrs, idStr)
		roleRefs = append(roleRefs, RoleRefDto{ID: idStr, Name: vr.Name})
	}

	var perms []string
	if len(roleUUIDs) > 0 {
		perms, _ = s.queries.ListPermissionsForRoleIDs(ctx, roleUUIDs)
	}
	if perms == nil {
		perms = []string{}
	}

	return &EmployeeAccessResultDto{
		EmployeeID:  targetID.String(),
		Role:        updated.Role,
		RoleID:      uuidPtrStr(updated.RoleID),
		RoleIDs:     roleIDStrs,
		Roles:       roleRefs,
		Permissions: auth.EncodePermissions(perms),
		Version:     updated.Version,
	}, nil
}

func (s *Service) UpdateStatus(ctx context.Context, callerID, orgID, targetID uuid.UUID, in UpdateEmployeeStatusBody) (*EmployeeStatusResultDto, error) {
	if callerID == targetID && !in.Active {
		return nil, httpx.BadRequest("SELF_SUSPEND_BLOCKED", "You cannot suspend your own account")
	}

	existing, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}
	if existing.IsOrgAdmin {
		return nil, httpx.Forbidden("Organization administrator account cannot be suspended")
	}

	empStatus := "active"
	if !in.Active {
		empStatus = "suspended"
	}
	if in.EmploymentStatus != nil && strings.TrimSpace(*in.EmploymentStatus) != "" {
		empStatus = strings.TrimSpace(*in.EmploymentStatus)
	}
	nextActive := in.Active && empStatus == "active"

	if nextActive && !existing.Active {
		seatStatus, seatErr := s.queries.GetOrgEmployeeSeatStatus(ctx, orgID)
		if seatErr == nil && seatStatus.ActiveEmployees >= seatStatus.MaxEmployees {
			return nil, httpx.Conflict("SEAT_QUOTA_EXCEEDED", fmt.Sprintf("Organization plan seat limit (%d employees) has been reached", seatStatus.MaxEmployees))
		}
	}

	var updated sqlc.UpdateEmployeeStatusRow
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		var txErr error
		updated, txErr = qtx.UpdateEmployeeStatus(ctx, sqlc.UpdateEmployeeStatusParams{
			ID:               targetID,
			OrgID:            &orgID,
			Active:           nextActive,
			EmploymentStatus: empStatus,
		})
		if txErr != nil {
			return txErr
		}
		if !nextActive {
			return qtx.RevokeAllUserRefreshTokens(ctx, targetID)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	s.invalidateOrgAndUser(ctx, orgID, targetID.String())

	return &EmployeeStatusResultDto{
		EmployeeID:       targetID.String(),
		Active:           updated.Active,
		EmploymentStatus: updated.EmploymentStatus,
		Version:          updated.Version,
	}, nil
}

func (s *Service) DeleteEmployee(ctx context.Context, callerID, orgID, targetID uuid.UUID) (*DeletedEmployeeDto, error) {
	if callerID == targetID {
		return nil, httpx.BadRequest("SELF_DELETE_BLOCKED", "You cannot delete your own account")
	}

	existing, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}
	if existing.IsOrgAdmin || strings.EqualFold(existing.Role, "superadmin") {
		return nil, httpx.Forbidden("Organization administrator accounts cannot be deleted")
	}

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		for _, fn := range []func(context.Context, *uuid.UUID) error{
			qtx.ClearDeletedEmployeeReferences,
			qtx.ClearDeletedEmployeeAttendanceRefs,
			qtx.ClearDeletedEmployeeOvertimeRefs,
			qtx.ClearDeletedEmployeeLeaveApproverRefs,
			qtx.ClearDeletedEmployeeLeaveHRVerifiedRefs,
			qtx.ClearDeletedEmployeeLeaveHROverrideRefs,
			qtx.ClearDeletedEmployeeLeaveAuditRefs,
			qtx.ClearDeletedEmployeePerfReviewRefs,
			qtx.ClearDeletedEmployeePayRunRefs,
		} {
			if err := fn(ctx, &targetID); err != nil {
				return err
			}
		}
		return qtx.DeleteEmployeeByID(ctx, sqlc.DeleteEmployeeByIDParams{
			ID:    targetID,
			OrgID: &orgID,
		})
	})
	if err != nil {
		return nil, fmt.Errorf("deleting employee: %w", err)
	}

	s.invalidateOrgAndUser(ctx, orgID, targetID.String())
	return &DeletedEmployeeDto{ID: targetID.String()}, nil
}

func (s *Service) ResetPassword(ctx context.Context, orgID, targetID uuid.UUID) (*ResetPasswordResultDto, error) {
	existing, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}
	if existing.IsOrgAdmin || strings.EqualFold(existing.Role, "superadmin") {
		return nil, httpx.Forbidden("Cannot reset password for a protected administrator account")
	}

	tempPw, err := generateTempPassword()
	if err != nil {
		return nil, err
	}
	pwHash, err := bcrypt.GenerateFromPassword([]byte(tempPw), bcrypt.DefaultCost)
	if err != nil {
		return nil, fmt.Errorf("hashing temporary password: %w", err)
	}

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if err := qtx.ResetEmployeePasswordHash(ctx, sqlc.ResetEmployeePasswordHashParams{
			ID:           targetID,
			OrgID:        &orgID,
			PasswordHash: string(pwHash),
			TempPassword: nil,
		}); err != nil {
			return err
		}
		return qtx.RevokeAllUserRefreshTokens(ctx, targetID)
	})
	if err != nil {
		return nil, err
	}

	return &ResetPasswordResultDto{
		UserID:             targetID.String(),
		Email:              existing.Email,
		TemporaryPassword:  tempPw,
		MustChangePassword: true,
	}, nil
}

func isEmployeeLeaveTypeAllowedForGender(leaveType string, gender *string) bool {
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

func (s *Service) GetLeaveBalances(ctx context.Context, orgID, targetID uuid.UUID) ([]LeaveBalanceItemDto, error) {
	emp, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}

	rows, err := s.queries.ListEmployeeLeaveBalances(ctx, sqlc.ListEmployeeLeaveBalancesParams{
		UserID: targetID,
		Year:   int32(s.clock.Now().Year()),
	})
	if err != nil {
		return nil, err
	}

	out := make([]LeaveBalanceItemDto, 0, len(rows))
	for _, r := range rows {
		if !isEmployeeLeaveTypeAllowedForGender(r.LeaveType, emp.Gender) {
			continue
		}
		avail := max(0.0, r.AllocatedDays+r.CarriedOverDays-r.UsedDays-r.PendingDays)
		out = append(out, LeaveBalanceItemDto{
			LeaveType:       r.LeaveType,
			AllocatedDays:   r.AllocatedDays,
			UsedDays:        r.UsedDays,
			PendingDays:     r.PendingDays,
			CarriedOverDays: r.CarriedOverDays,
			AvailableDays:   avail,
		})
	}
	return out, nil
}

func (s *Service) UpdateLeaveBalances(ctx context.Context, orgID, targetID uuid.UUID, in UpdateLeaveBalancesBody) ([]LeaveBalanceItemDto, error) {
	if len(in.Entitlements) == 0 {
		return nil, httpx.ValidationError("Provide at least one leave entitlement")
	}

	if _, err := s.queries.GetEmployeeByID(ctx, sqlc.GetEmployeeByIDParams{ID: targetID, OrgID: &orgID}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Employee not found")
		}
		return nil, err
	}

	normalized := make(map[string]float64, len(in.Entitlements))
	for rawType, days := range in.Entitlements {
		canonical, ok := allowedLeaveTypes[strings.ToLower(strings.TrimSpace(rawType))]
		if !ok || days < 0 || days > 365 {
			return nil, httpx.ValidationError(fmt.Sprintf("Invalid leave entitlement '%s' (must be a valid leave type between 0 and 365 days)", rawType))
		}
		normalized[canonical] = days
	}

	year := int32(s.clock.Now().Year())
	err := database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		existing, txErr := qtx.ListEmployeeLeaveBalances(ctx, sqlc.ListEmployeeLeaveBalancesParams{
			UserID: targetID,
			Year:   year,
		})
		if txErr != nil {
			return txErr
		}

		byCanonical := make(map[string]uuid.UUID, len(existing))
		for _, b := range existing {
			key := strings.ToLower(strings.TrimSpace(b.LeaveType))
			if mapped, ok := allowedLeaveTypes[key]; ok {
				byCanonical[mapped] = b.ID
			} else {
				byCanonical[b.LeaveType] = b.ID
			}
		}

		for leaveType, days := range normalized {
			numDays := floatToNumeric(days, 2)
			if balID, exists := byCanonical[leaveType]; exists {
				if _, updErr := qtx.UpdateLeaveBalanceEntitlement(ctx, sqlc.UpdateLeaveBalanceEntitlementParams{
					ID:            balID,
					AllocatedDays: numDays,
				}); updErr != nil {
					if errors.Is(updErr, pgx.ErrNoRows) {
						return httpx.Conflict("ENTITLEMENT_BELOW_RESERVED", fmt.Sprintf("%s entitlement cannot be less than days already used or pending", leaveType))
					}
					return updErr
				}
			} else {
				if insErr := qtx.InsertLeaveBalance(ctx, sqlc.InsertLeaveBalanceParams{
					OrgID:         &orgID,
					UserID:        targetID,
					LeaveType:     leaveType,
					Year:          year,
					AllocatedDays: numDays,
				}); insErr != nil {
					return insErr
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	if s.cache != nil {
		s.cache.Delete(ctx, "omni:leaves:balances:"+targetID.String())
	}
	return s.GetLeaveBalances(ctx, orgID, targetID)
}

type initialLeaveAlloc struct {
	leaveType string
	days      float64
}

func resolveInitialLeaveEntitlements(policies []sqlc.ListOrgLeavePoliciesSimpleRow) []initialLeaveAlloc {
	if len(policies) == 0 {
		return []initialLeaveAlloc{
			{leaveType: "Annual", days: 10},
			{leaveType: "Medical", days: 30},
			{leaveType: "Casual", days: 6},
			{leaveType: "Unpaid", days: 30},
		}
	}
	out := make([]initialLeaveAlloc, 0, len(policies))
	for _, p := range policies {
		lt := p.LeaveType
		if mapped, ok := allowedLeaveTypes[strings.ToLower(strings.TrimSpace(lt))]; ok {
			lt = mapped
		}
		out = append(out, initialLeaveAlloc{
			leaveType: lt,
			days:      p.AnnualEntitlement,
		})
	}
	return out
}

func generateTempPassword() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("generating cryptographic random password: %w", err)
	}
	var sb strings.Builder
	sb.WriteString("WorkHub#")
	for _, v := range b {
		sb.WriteByte(tempPasswordAlphabet[int(v)%len(tempPasswordAlphabet)])
	}
	return sb.String(), nil
}

func encodeAllowance(breakdown *auth.AllowanceBreakdown, fallback *float64) (float64, []byte) {
	if breakdown != nil {
		total := max(breakdown.Transport, 0) + max(breakdown.Meal, 0) + max(breakdown.Other, 0)
		raw, _ := json.Marshal(breakdown)
		return total, raw
	}
	if fallback != nil && *fallback >= 0 {
		return *fallback, nil
	}
	return 0, nil
}

func parseOptionalDate(raw *string, fallback time.Time) (pgtype.Date, error) {
	if raw == nil || strings.TrimSpace(*raw) == "" {
		return pgtype.Date{
			Time:  time.Date(fallback.Year(), fallback.Month(), fallback.Day(), 0, 0, 0, 0, time.UTC),
			Valid: true,
		}, nil
	}
	t, err := timeutil.ParseISODate(strings.TrimSpace(*raw))
	if err != nil {
		return pgtype.Date{}, httpx.ValidationError(err.Error())
	}
	return pgtype.Date{Time: t, Valid: true}, nil
}

func parseNullableDate(raw *string) (pgtype.Date, error) {
	if raw == nil || strings.TrimSpace(*raw) == "" {
		return pgtype.Date{}, nil
	}
	t, err := timeutil.ParseISODate(strings.TrimSpace(*raw))
	if err != nil {
		return pgtype.Date{}, httpx.ValidationError(err.Error())
	}
	return pgtype.Date{Time: t, Valid: true}, nil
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

func mergeOptionalStr(incoming, existing *string) *string {
	if incoming == nil {
		return existing
	}
	return trimPtr(incoming)
}

func uuidPtrStr(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

func datePtrStr(d pgtype.Date) *string {
	if !d.Valid {
		return nil
	}
	s := d.Time.Format(timeutil.DateLayout)
	return &s
}

func pgTimeToHHMM(t pgtype.Time) *string {
	if !t.Valid {
		return nil
	}
	totalSec := t.Microseconds / 1_000_000
	hours := (totalSec / 3600) % 24
	mins := (totalSec % 3600) / 60
	formatted := fmt.Sprintf("%02d:%02d", hours, mins)
	return &formatted
}

func defaultDesignationForRole(role string) string {
	switch strings.ToLower(role) {
	case "admin":
		return "Administrator"
	case "hr":
		return "HR Specialist"
	case "manager":
		return "Team Manager"
	case "payroll", "finance":
		return "Payroll Specialist"
	case "director":
		return "Director"
	case "c_level":
		return "Executive"
	default:
		return "Staff"
	}
}
