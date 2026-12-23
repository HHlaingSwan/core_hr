package organization

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"slices"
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
	"github.com/HHlaingSwan/core_hr/internal/platform/netutil"
)

var nonDeptCodeChars = regexp.MustCompile(`[^A-Z0-9_-]`)

type Service struct {
	pool        *pgxpool.Pool
	queries     *sqlc.Queries
	cache       *cache.Store
	appTimezone string
	defGPS      bool
	defWifiIP   bool
}

func NewService(
	pool *pgxpool.Pool,
	queries *sqlc.Queries,
	cacheStore *cache.Store,
	appTimezone string,
	defaultGPS, defaultWifiIP bool,
) *Service {
	return &Service{
		pool:        pool,
		queries:     queries,
		cache:       cacheStore,
		appTimezone: appTimezone,
		defGPS:      defaultGPS,
		defWifiIP:   defaultWifiIP,
	}
}

func OrgTreeCacheKey(orgID uuid.UUID) string {
	return "org_chart:" + orgID.String()
}

func OrgVerificationCacheKey(orgID uuid.UUID) string {
	return "omni:org:verification:" + orgID.String()
}

func (s *Service) InvalidateOrgTree(ctx context.Context, orgID uuid.UUID) {
	if s.cache != nil {
		s.cache.Delete(ctx, OrgTreeCacheKey(orgID))
	}
}

func (s *Service) GetOrgTree(ctx context.Context, orgID uuid.UUID) ([]OrgTreeNodeDto, error) {
	cacheKey := OrgTreeCacheKey(orgID)
	if s.cache != nil {
		var cached []OrgTreeNodeDto
		if s.cache.GetJSON(ctx, cacheKey, &cached) {
			return cached, nil
		}
	}

	g, gctx := errgroup.WithContext(ctx)
	var (
		members      []sqlc.ListOrgTreeMembersRow
		userRoleRows []sqlc.ListOrgUserRoleAssignmentsRow
		orgRoles     []sqlc.Role
		rolePerms    []sqlc.ListOrgRolePermissionsRow
	)

	g.Go(func() error {
		var err error
		members, err = s.queries.ListOrgTreeMembers(gctx, &orgID)
		return err
	})
	g.Go(func() error {
		var err error
		userRoleRows, err = s.queries.ListOrgUserRoleAssignments(gctx, &orgID)
		return err
	})
	g.Go(func() error {
		var err error
		orgRoles, err = s.queries.ListOrgRoles(gctx, &orgID)
		return err
	})
	g.Go(func() error {
		var err error
		rolePerms, err = s.queries.ListOrgRolePermissions(gctx, &orgID)
		return err
	})

	if err := g.Wait(); err != nil {
		return nil, fmt.Errorf("loading organization tree: %w", err)
	}

	permsByRole := make(map[uuid.UUID][]string, len(orgRoles))
	for _, rp := range rolePerms {
		permsByRole[rp.RoleID] = append(permsByRole[rp.RoleID], rp.PermissionCode)
	}

	roleByID := make(map[uuid.UUID]sqlc.Role, len(orgRoles))
	for _, r := range orgRoles {
		roleByID[r.ID] = r
	}

	userRoleIDs := make(map[uuid.UUID][]uuid.UUID, len(members))
	for _, ur := range userRoleRows {
		userRoleIDs[ur.UserID] = append(userRoleIDs[ur.UserID], ur.RoleID)
	}

	visibleSet := make(map[uuid.UUID]struct{}, len(members))
	for _, m := range members {
		visibleSet[m.ID] = struct{}{}
	}

	rawMgr := make(map[uuid.UUID]*uuid.UUID, len(members))
	for _, m := range members {
		if m.ManagerID != nil && *m.ManagerID != m.ID {
			if _, ok := visibleSet[*m.ManagerID]; ok {
				mgrCopy := *m.ManagerID
				rawMgr[m.ID] = &mgrCopy
			}
		}
	}

	// Guard against accidental manager cycles before serializing the org tree.
	safeMgr := make(map[uuid.UUID]*uuid.UUID, len(members))
	for _, m := range members {
		curr := rawMgr[m.ID]
		visited := map[uuid.UUID]struct{}{m.ID: {}}
		hasCycle := false
		for curr != nil {
			if _, seen := visited[*curr]; seen {
				hasCycle = true
				break
			}
			visited[*curr] = struct{}{}
			curr = rawMgr[*curr]
		}
		if !hasCycle {
			safeMgr[m.ID] = rawMgr[m.ID]
		}
	}

	nodes := make([]OrgTreeNodeDto, 0, len(members))
	for _, m := range members {
		assigned := userRoleIDs[m.ID]
		if len(assigned) == 0 && m.RoleID != nil {
			assigned = []uuid.UUID{*m.RoleID}
		}

		var resolvedRoles []sqlc.Role
		for _, rid := range assigned {
			if r, ok := roleByID[rid]; ok {
				resolvedRoles = append(resolvedRoles, r)
			}
		}
		slices.SortFunc(resolvedRoles, func(a, b sqlc.Role) int {
			return cmp.Compare(a.RankLevel, b.RankLevel)
		})

		var roleName *string
		var effectiveRank *int32
		if len(resolvedRoles) > 0 {
			rn := resolvedRoles[0].Name
			rl := resolvedRoles[0].RankLevel
			roleName = &rn
			effectiveRank = &rl
		}
		if m.OrgRank != nil {
			or := *m.OrgRank
			effectiveRank = &or
		}

		permSet := make(map[string]struct{})
		var perms []string
		for _, rid := range assigned {
			for _, code := range permsByRole[rid] {
				if _, seen := permSet[code]; !seen {
					permSet[code] = struct{}{}
					perms = append(perms, code)
				}
			}
		}
		if perms == nil {
			perms = []string{}
		}

		mgrUUID := safeMgr[m.ID]
		var mgrName *string
		if mgrUUID != nil {
			mgrName = m.ManagerName
		}

		nodes = append(nodes, OrgTreeNodeDto{
			ID:             m.ID.String(),
			EmployeeCode:   m.EmployeeCode,
			Name:           m.Name,
			Email:          m.Email,
			AvatarURL:      m.AvatarUrl,
			Role:           auth.NormalizeRole(m.Role, m.IsOrgAdmin),
			RoleID:         uuidPtrStr(m.RoleID),
			RoleName:       roleName,
			IsOrgAdmin:     m.IsOrgAdmin,
			BranchID:       uuidPtrStr(m.BranchID),
			DepartmentID:   uuidPtrStr(m.DepartmentID),
			DepartmentName: m.DepartmentName,
			Designation:    m.Designation,
			OrgRank:        m.OrgRank,
			RankLevel:      effectiveRank,
			ManagerID:      uuidPtrStr(mgrUUID),
			ManagerName:    mgrName,
			Permissions:    auth.EncodePermissions(perms),
			Active:         m.Active,
		})
	}

	if s.cache != nil {
		_ = s.cache.SetJSON(ctx, cacheKey, nodes, 2*time.Minute)
	}
	return nodes, nil
}

func (s *Service) GetAttendanceSettings(ctx context.Context, orgID uuid.UUID) (*AttendanceSettingsDto, error) {
	cacheKey := OrgVerificationCacheKey(orgID)
	if s.cache != nil {
		var cached AttendanceSettingsDto
		if s.cache.GetJSON(ctx, cacheKey, &cached) {
			return &cached, nil
		}
	}

	row, err := s.queries.GetOrgAttendanceSettings(ctx, orgID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return &AttendanceSettingsDto{
				GPSCheck:    s.defGPS,
				WifiIPCheck: s.defWifiIP,
				Timezone:    s.appTimezone,
			}, nil
		}
		return nil, fmt.Errorf("loading organization attendance settings: %w", err)
	}

	res := &AttendanceSettingsDto{
		GPSCheck:    row.GpsCheck,
		WifiIPCheck: row.WifiIpCheck,
		Timezone:    s.appTimezone,
	}
	if s.cache != nil {
		_ = s.cache.SetJSON(ctx, cacheKey, res, 5*time.Minute)
	}
	return res, nil
}

func (s *Service) UpdateAttendanceSettings(ctx context.Context, orgID uuid.UUID, in UpdateAttendanceSettingsBody) (*AttendanceSettingsDto, error) {
	updated, err := s.queries.UpdateOrgAttendanceSettings(ctx, sqlc.UpdateOrgAttendanceSettingsParams{
		ID:          orgID,
		GpsCheck:    in.GPSCheck,
		WifiIpCheck: in.WifiIPCheck,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Organization not found")
		}
		return nil, fmt.Errorf("updating organization attendance settings: %w", err)
	}

	res := &AttendanceSettingsDto{
		GPSCheck:    updated.GpsCheck,
		WifiIPCheck: updated.WifiIpCheck,
		Timezone:    s.appTimezone,
	}
	if s.cache != nil {
		s.cache.Delete(ctx, OrgVerificationCacheKey(orgID))
	}
	return res, nil
}

func (s *Service) ListBranches(ctx context.Context, orgID uuid.UUID, includeInactive bool) ([]BranchDto, error) {
	rows, err := s.queries.ListBranchesByOrg(ctx, sqlc.ListBranchesByOrgParams{
		OrgID:           &orgID,
		IncludeInactive: includeInactive,
	})
	if err != nil {
		return nil, fmt.Errorf("listing organization branches: %w", err)
	}

	out := make([]BranchDto, 0, len(rows))
	for _, r := range rows {
		ips := r.AllowedIps
		if ips == nil {
			ips = []string{}
		}
		out = append(out, BranchDto{
			ID:           r.ID.String(),
			OrgID:        orgID.String(),
			Name:         r.Name,
			Code:         r.Code,
			Latitude:     r.Latitude,
			Longitude:    r.Longitude,
			RadiusMeters: r.RadiusMeters,
			Address:      r.Address,
			AllowedIPs:   ips,
			IsActive:     r.IsActive,
			CreatedAt:    r.CreatedAt,
		})
	}
	return out, nil
}

func (s *Service) CreateBranch(ctx context.Context, orgID uuid.UUID, in CreateBranchBody) (*BranchDto, error) {
	name := strings.TrimSpace(in.Name)
	address := strings.TrimSpace(in.Address)
	if name == "" || address == "" {
		return nil, httpx.ValidationError("name and address are required")
	}

	radius := int32(200)
	if in.RadiusMeters != nil {
		radius = min(max(*in.RadiusMeters, 20), 5000)
	}

	created, err := s.queries.InsertBranch(ctx, sqlc.InsertBranchParams{
		OrgID:        &orgID,
		Name:         name,
		Code:         trimPtr(in.Code),
		Latitude:     floatToNumeric(in.Latitude, 7),
		Longitude:    floatToNumeric(in.Longitude, 7),
		RadiusMeters: radius,
		Address:      &address,
		AllowedIps:   netutil.SanitizeAllowedIPs(in.AllowedIPs),
	})
	if err != nil {
		return nil, fmt.Errorf("creating branch: %w", err)
	}

	ips := created.AllowedIps
	if ips == nil {
		ips = []string{}
	}
	return &BranchDto{
		ID:           created.ID.String(),
		OrgID:        orgID.String(),
		Name:         created.Name,
		Code:         created.Code,
		Latitude:     created.Latitude,
		Longitude:    created.Longitude,
		RadiusMeters: created.RadiusMeters,
		Address:      created.Address,
		AllowedIPs:   ips,
		IsActive:     created.IsActive,
		CreatedAt:    created.CreatedAt,
	}, nil
}

func (s *Service) UpdateBranch(ctx context.Context, orgID, branchID uuid.UUID, in UpdateBranchBody) (*BranchDto, error) {
	existing, err := s.queries.GetBranchByID(ctx, sqlc.GetBranchByIDParams{
		ID:    branchID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Branch not found")
		}
		return nil, fmt.Errorf("loading branch: %w", err)
	}

	name := existing.Name
	if in.Name != nil && strings.TrimSpace(*in.Name) != "" {
		name = strings.TrimSpace(*in.Name)
	}
	code := existing.Code
	if in.Code != nil {
		code = trimPtr(in.Code)
	}
	lat := existing.Latitude
	if in.Latitude != nil {
		lat = *in.Latitude
	}
	lng := existing.Longitude
	if in.Longitude != nil {
		lng = *in.Longitude
	}
	radius := existing.RadiusMeters
	if in.RadiusMeters != nil {
		radius = min(max(*in.RadiusMeters, 20), 5000)
	}
	address := existing.Address
	if in.Address != nil {
		address = trimPtr(in.Address)
	}
	allowedIPs := existing.AllowedIps
	if in.AllowedIPs != nil {
		allowedIPs = netutil.SanitizeAllowedIPs(in.AllowedIPs)
	}
	if allowedIPs == nil {
		allowedIPs = []string{}
	}
	isActive := existing.IsActive
	if in.IsActive != nil {
		isActive = *in.IsActive
	}

	updated, err := s.queries.UpdateBranch(ctx, sqlc.UpdateBranchParams{
		ID:           branchID,
		OrgID:        &orgID,
		Name:         name,
		Code:         code,
		Latitude:     floatToNumeric(lat, 7),
		Longitude:    floatToNumeric(lng, 7),
		RadiusMeters: radius,
		Address:      address,
		AllowedIps:   allowedIPs,
		IsActive:     isActive,
	})
	if err != nil {
		return nil, fmt.Errorf("updating branch: %w", err)
	}

	return &BranchDto{
		ID:           updated.ID.String(),
		OrgID:        orgID.String(),
		Name:         updated.Name,
		Code:         updated.Code,
		Latitude:     updated.Latitude,
		Longitude:    updated.Longitude,
		RadiusMeters: updated.RadiusMeters,
		Address:      updated.Address,
		AllowedIPs:   updated.AllowedIps,
		IsActive:     updated.IsActive,
		CreatedAt:    updated.CreatedAt,
	}, nil
}

func (s *Service) DeactivateBranch(ctx context.Context, orgID, branchID uuid.UUID) (*httpx.DeletedIDDto, error) {
	deletedID, err := s.queries.DeactivateBranch(ctx, sqlc.DeactivateBranchParams{
		ID:    branchID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Branch not found")
		}
		return nil, fmt.Errorf("deactivating branch: %w", err)
	}
	return &httpx.DeletedIDDto{ID: deletedID.String()}, nil
}

func (s *Service) ResolveMapLink(ctx context.Context, rawURL string) (*ResolvedMapLinkDto, error) {
	lat, lng, resolved, err := netutil.ResolveGoogleMapsCoords(ctx, rawURL)
	if err != nil {
		return nil, httpx.BadRequest("MAP_LINK_UNRESOLVABLE", err.Error())
	}
	return &ResolvedMapLinkDto{
		Latitude:    lat,
		Longitude:   lng,
		ResolvedURL: resolved,
	}, nil
}

func (s *Service) ListDepartments(ctx context.Context, orgID uuid.UUID) ([]DepartmentDto, error) {
	rows, err := s.queries.ListDepartmentsByOrg(ctx, &orgID)
	if err != nil {
		return nil, fmt.Errorf("listing departments: %w", err)
	}
	out := make([]DepartmentDto, 0, len(rows))
	for _, r := range rows {
		out = append(out, DepartmentDto{
			ID:                 r.ID.String(),
			Name:               r.Name,
			Code:               r.Code,
			BranchID:           uuidPtrStr(r.BranchID),
			BranchName:         r.BranchName,
			ParentDepartmentID: uuidPtrStr(r.ParentDepartmentID),
			LeadID:             uuidPtrStr(r.LeadID),
			CreatedAt:          r.CreatedAt,
		})
	}
	return out, nil
}

func (s *Service) CreateDepartment(ctx context.Context, orgID uuid.UUID, in UpsertDepartmentBody) (*DepartmentDto, error) {
	name := strings.TrimSpace(in.Name)
	branchID, err := uuid.Parse(strings.TrimSpace(in.BranchID))
	if err != nil || name == "" {
		return nil, httpx.ValidationError("Valid department name and branchId are required")
	}

	branch, err := s.queries.GetBranchByID(ctx, sqlc.GetBranchByIDParams{
		ID:    branchID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.BadRequest("INVALID_BRANCH", "Selected office location does not belong to your organization")
		}
		return nil, fmt.Errorf("validating department branch: %w", err)
	}

	dup, err := s.queries.CheckDuplicateDepartment(ctx, sqlc.CheckDuplicateDepartmentParams{
		OrgID:    &orgID,
		BranchID: &branch.ID,
		Name:     name,
	})
	if err != nil {
		return nil, fmt.Errorf("checking duplicate department: %w", err)
	}
	if dup {
		return nil, httpx.Conflict("DEPARTMENT_EXISTS", "Department already exists in this office location")
	}

	code := deriveDeptCode(in.Code, name, "DEPT")
	created, err := s.queries.InsertDepartment(ctx, sqlc.InsertDepartmentParams{
		OrgID:    &orgID,
		BranchID: &branch.ID,
		Name:     name,
		Code:     code,
	})
	if err != nil {
		return nil, fmt.Errorf("creating department: %w", err)
	}

	s.InvalidateOrgTree(ctx, orgID)
	return &DepartmentDto{
		ID:                 created.ID.String(),
		Name:               created.Name,
		Code:               created.Code,
		BranchID:           uuidPtrStr(created.BranchID),
		BranchName:         &branch.Name,
		ParentDepartmentID: uuidPtrStr(created.ParentDepartmentID),
		LeadID:             uuidPtrStr(created.LeadID),
		CreatedAt:          created.CreatedAt,
	}, nil
}

func (s *Service) UpdateDepartment(ctx context.Context, orgID, deptID uuid.UUID, in UpsertDepartmentBody) (*DepartmentDto, error) {
	name := strings.TrimSpace(in.Name)
	branchID, err := uuid.Parse(strings.TrimSpace(in.BranchID))
	if err != nil || name == "" {
		return nil, httpx.ValidationError("Valid department name and branchId are required")
	}

	existing, err := s.queries.GetDepartmentByID(ctx, sqlc.GetDepartmentByIDParams{
		ID:    deptID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Department not found")
		}
		return nil, fmt.Errorf("loading department: %w", err)
	}

	branch, err := s.queries.GetBranchByID(ctx, sqlc.GetBranchByIDParams{
		ID:    branchID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.BadRequest("INVALID_BRANCH", "Selected office location does not belong to your organization")
		}
		return nil, fmt.Errorf("validating department branch: %w", err)
	}

	dup, err := s.queries.CheckDuplicateDepartment(ctx, sqlc.CheckDuplicateDepartmentParams{
		OrgID:     &orgID,
		BranchID:  &branch.ID,
		Name:      name,
		ExcludeID: &deptID,
	})
	if err != nil {
		return nil, fmt.Errorf("checking duplicate department: %w", err)
	}
	if dup {
		return nil, httpx.Conflict("DEPARTMENT_EXISTS", "Department already exists in this office location")
	}

	code := deriveDeptCode(in.Code, name, existing.Code)
	var updated sqlc.UpdateDepartmentRow

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		var txErr error
		updated, txErr = qtx.UpdateDepartment(ctx, sqlc.UpdateDepartmentParams{
			ID:       deptID,
			OrgID:    &orgID,
			Name:     name,
			Code:     code,
			BranchID: &branch.ID,
		})
		if txErr != nil {
			return fmt.Errorf("updating department: %w", txErr)
		}
		if existing.Name != name {
			if txErr = qtx.SyncUsersDepartmentName(ctx, sqlc.SyncUsersDepartmentNameParams{
				OrgID:          &orgID,
				DepartmentID:   &deptID,
				DepartmentName: &name,
			}); txErr != nil {
				return fmt.Errorf("syncing user department names: %w", txErr)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	s.InvalidateOrgTree(ctx, orgID)
	return &DepartmentDto{
		ID:                 updated.ID.String(),
		Name:               updated.Name,
		Code:               updated.Code,
		BranchID:           uuidPtrStr(updated.BranchID),
		BranchName:         &branch.Name,
		ParentDepartmentID: uuidPtrStr(updated.ParentDepartmentID),
		LeadID:             uuidPtrStr(updated.LeadID),
		CreatedAt:          updated.CreatedAt,
	}, nil
}

// DeleteDepartment clears users.department_id & department_name inside the transaction BEFORE deleting the department
// (fixing the v1.0.0 FK ON DELETE SET NULL cascade bug where department_name stayed stale).
func (s *Service) DeleteDepartment(ctx context.Context, orgID, deptID uuid.UUID) (*httpx.DeletedIDDto, error) {
	var deleted uuid.UUID
	err := database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if _, err := qtx.GetDepartmentByID(ctx, sqlc.GetDepartmentByIDParams{
			ID:    deptID,
			OrgID: &orgID,
		}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return httpx.NotFound("Department not found")
			}
			return err
		}

		if err := qtx.ClearUsersDepartmentBeforeDelete(ctx, sqlc.ClearUsersDepartmentBeforeDeleteParams{
			OrgID:        &orgID,
			DepartmentID: &deptID,
		}); err != nil {
			return fmt.Errorf("clearing users department references: %w", err)
		}

		var delErr error
		deleted, delErr = qtx.DeleteDepartmentByID(ctx, sqlc.DeleteDepartmentByIDParams{
			ID:    deptID,
			OrgID: &orgID,
		})
		return delErr
	})
	if err != nil {
		return nil, err
	}

	s.InvalidateOrgTree(ctx, orgID)
	return &httpx.DeletedIDDto{ID: deleted.String()}, nil
}

func deriveDeptCode(explicit *string, name, fallback string) string {
	raw := ""
	if explicit != nil && strings.TrimSpace(*explicit) != "" {
		raw = strings.TrimSpace(*explicit)
	} else if len(name) >= 4 {
		raw = name[:4]
	} else {
		raw = name
	}
	cleaned := nonDeptCodeChars.ReplaceAllString(strings.ToUpper(raw), "")
	if cleaned == "" {
		if fallback != "" {
			return fallback
		}
		return "DEPT"
	}
	return cleaned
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

func uuidPtrStr(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}
