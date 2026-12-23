package rbac

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/errgroup"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/platform/cache"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
)

const permissionsCatalogCacheKey = "omni:permissions:catalog"

var permCodePattern = regexp.MustCompile(`^[a-z0-9_]+(:[a-z0-9_]+)+$`)

type Service struct {
	pool     *pgxpool.Pool
	queries  *sqlc.Queries
	cache    *cache.Store
	guard    *middleware.Guard
	seedMu   sync.Mutex
	isSeeded bool
}

func NewService(pool *pgxpool.Pool, queries *sqlc.Queries, cacheStore *cache.Store, guard *middleware.Guard) *Service {
	return &Service{
		pool:    pool,
		queries: queries,
		cache:   cacheStore,
		guard:   guard,
	}
}

func (s *Service) ensureDefaultPermissions(ctx context.Context) error {
	s.seedMu.Lock()
	defer s.seedMu.Unlock()
	if s.isSeeded {
		return nil
	}
	for _, p := range DefaultPermissions {
		desc := p.Description
		if err := s.queries.UpsertSystemPermission(ctx, sqlc.UpsertSystemPermissionParams{
			Code:        p.Code,
			Name:        p.Name,
			Description: &desc,
			Module:      p.Module,
		}); err != nil {
			return fmt.Errorf("seeding permission %s: %w", p.Code, err)
		}
	}
	s.isSeeded = true
	return nil
}

func (s *Service) ListPermissions(ctx context.Context) (*PermissionsCatalogDto, error) {
	if s.cache != nil {
		var cached PermissionsCatalogDto
		if s.cache.GetJSON(ctx, permissionsCatalogCacheKey, &cached) {
			return &cached, nil
		}
	}

	if err := s.ensureDefaultPermissions(ctx); err != nil {
		return nil, err
	}

	rows, err := s.queries.ListAllPermissions(ctx)
	if err != nil {
		return nil, fmt.Errorf("listing permissions catalog: %w", err)
	}

	all := make([]PermissionDto, 0, len(rows))
	grouped := make(map[string][]PermissionDto)
	for _, r := range rows {
		desc := ""
		if r.Description != nil {
			desc = *r.Description
		}
		dto := PermissionDto{
			ID:          r.ID.String(),
			Code:        r.Code,
			Name:        r.Name,
			Description: desc,
			Module:      r.Module,
			IsSystem:    IsBuiltInPermission(r.Code),
			CreatedAt:   r.CreatedAt,
		}
		all = append(all, dto)
		grouped[r.Module] = append(grouped[r.Module], dto)
	}

	res := &PermissionsCatalogDto{
		Permissions: all,
		Grouped:     grouped,
	}
	if s.cache != nil {
		_ = s.cache.SetJSON(ctx, permissionsCatalogCacheKey, res, 5*time.Minute)
	}
	return res, nil
}

func (s *Service) CreatePermission(ctx context.Context, in CreatePermissionBody) (*PermissionDto, error) {
	code := strings.ToLower(strings.TrimSpace(in.Code))
	module := strings.ToLower(strings.TrimSpace(in.Module))
	name := strings.TrimSpace(in.Name)

	if !permCodePattern.MatchString(code) {
		return nil, httpx.ValidationError("Permission code must follow 'module:action' format using lowercase letters, numbers, underscores, and colons")
	}
	if name == "" || module == "" {
		return nil, httpx.ValidationError("Permission name and module are required")
	}

	if _, err := s.queries.GetPermissionByCode(ctx, code); err == nil {
		return nil, httpx.Conflict("PERMISSION_EXISTS", fmt.Sprintf("Permission code '%s' already exists", code))
	}

	var descPtr *string
	if in.Description != nil && strings.TrimSpace(*in.Description) != "" {
		d := strings.TrimSpace(*in.Description)
		descPtr = &d
	}

	created, err := s.queries.CreateCustomPermission(ctx, sqlc.CreateCustomPermissionParams{
		Code:        code,
		Name:        name,
		Description: descPtr,
		Module:      module,
	})
	if err != nil {
		return nil, fmt.Errorf("creating custom permission: %w", err)
	}

	if s.cache != nil {
		s.cache.Delete(ctx, permissionsCatalogCacheKey)
	}

	desc := ""
	if created.Description != nil {
		desc = *created.Description
	}
	return &PermissionDto{
		ID:          created.ID.String(),
		Code:        created.Code,
		Name:        created.Name,
		Description: desc,
		Module:      created.Module,
		IsSystem:    false,
		CreatedAt:   created.CreatedAt,
	}, nil
}

func (s *Service) DeletePermission(ctx context.Context, rawCode string) (*DeletedCodeDto, error) {
	unescaped, err := url.PathUnescape(rawCode)
	if err != nil {
		unescaped = rawCode
	}
	code := strings.ToLower(strings.TrimSpace(unescaped))
	if IsBuiltInPermission(code) {
		return nil, httpx.BadRequest("SYSTEM_PERMISSION_PROTECTED", "Built-in system permissions cannot be deleted")
	}

	if _, err := s.queries.GetPermissionByCode(ctx, code); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Permission code not found")
		}
		return nil, err
	}

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if err := qtx.DeleteRolePermissionsByCode(ctx, code); err != nil {
			return err
		}
		if err := qtx.StripPermissionFromUsers(ctx, code); err != nil {
			return err
		}
		if err := qtx.StripPermissionFromAccessRules(ctx, code); err != nil {
			return err
		}
		return qtx.DeletePermissionByCode(ctx, code)
	})
	if err != nil {
		return nil, fmt.Errorf("deleting custom permission: %w", err)
	}

	if s.cache != nil {
		s.cache.Delete(ctx, permissionsCatalogCacheKey)
		s.cache.InvalidatePrefix(ctx, "omni:access-rules:")
	}
	if s.guard != nil {
		s.guard.InvalidateUserPermissions(ctx, "")
	}

	return &DeletedCodeDto{Code: code}, nil
}

func accessRulesCacheKey(orgID *uuid.UUID) string {
	if orgID == nil {
		return "omni:access-rules:global"
	}
	return "omni:access-rules:" + orgID.String()
}

func (s *Service) ListAccessRules(ctx context.Context, orgID *uuid.UUID) ([]ModuleAccessRuleDto, error) {
	cacheKey := accessRulesCacheKey(orgID)
	if s.cache != nil {
		var cached []ModuleAccessRuleDto
		if s.cache.GetJSON(ctx, cacheKey, &cached) && len(cached) > 0 {
			return cached, nil
		}
	}

	orderedKeys := make([]string, 0, len(DefaultModuleAccessRules))
	byKey := make(map[string]ModuleAccessRuleDto, len(DefaultModuleAccessRules))
	for _, def := range DefaultModuleAccessRules {
		orderedKeys = append(orderedKeys, def.ModuleKey)
		byKey[def.ModuleKey] = ModuleAccessRuleDto{
			ModuleKey:           def.ModuleKey,
			Mode:                def.Mode,
			RequiredPermissions: slices.Clone(def.RequiredPermissions),
			MatchMode:           def.MatchMode,
			FallbackRoles:       slices.Clone(def.FallbackRoles),
			IsOverridden:        false,
		}
	}

	rows, err := s.queries.ListModuleAccessRulesForOrg(ctx, orgID)
	if err == nil {
		// Global defaults first, then org-specific overrides
		for _, r := range rows {
			if r.OrgID == nil {
				if _, valid := byKey[r.ModuleKey]; valid {
					byKey[r.ModuleKey] = ModuleAccessRuleDto{
						ModuleKey:           r.ModuleKey,
						Mode:                r.Mode,
						RequiredPermissions: nonNilSlice(r.RequiredPermissions),
						MatchMode:           r.MatchMode,
						FallbackRoles:       nonNilSlice(r.FallbackRoles),
						IsOverridden:        false,
					}
				}
			}
		}
		if orgID != nil {
			for _, r := range rows {
				if r.OrgID != nil && *r.OrgID == *orgID {
					if _, valid := byKey[r.ModuleKey]; valid {
						byKey[r.ModuleKey] = ModuleAccessRuleDto{
							ModuleKey:           r.ModuleKey,
							Mode:                r.Mode,
							RequiredPermissions: nonNilSlice(r.RequiredPermissions),
							MatchMode:           r.MatchMode,
							FallbackRoles:       nonNilSlice(r.FallbackRoles),
							IsOverridden:        true,
						}
					}
				}
			}
		}
	}

	out := make([]ModuleAccessRuleDto, 0, len(orderedKeys))
	for _, k := range orderedKeys {
		out = append(out, byKey[k])
	}

	if s.cache != nil {
		_ = s.cache.SetJSON(ctx, cacheKey, out, 5*time.Minute)
	}
	return out, nil
}

func (s *Service) ListAllowedTabsForUser(ctx context.Context, orgID *uuid.UUID, eff *middleware.EffectivePermissions) ([]string, error) {
	if eff == nil {
		return []string{}, nil
	}
	role := strings.ToLower(strings.TrimSpace(eff.Role))
	if role == "superadmin" {
		return []string{"platformOrgs", "audit"}, nil
	}

	rules, err := s.ListAccessRules(ctx, orgID)
	if err != nil {
		return nil, err
	}

	hasWildcard := eff.IsOrgAdmin || slices.Contains(eff.Permissions, "*")
	permSet := make(map[string]struct{}, len(eff.Permissions))
	for _, p := range eff.Permissions {
		permSet[p] = struct{}{}
	}
	hasPerm := func(code string) bool {
		if hasWildcard {
			return true
		}
		_, ok := permSet[code]
		return ok
	}

	allowed := make([]string, 0, len(rules)+1)
	for _, rule := range rules {
		if rule.Mode == "platform" || rule.Mode == "disabled" {
			continue
		}
		if hasWildcard {
			allowed = append(allowed, rule.ModuleKey)
			continue
		}
		if rule.Mode == "baseline" {
			allowed = append(allowed, rule.ModuleKey)
			continue
		}
		// Gated rule
		if len(rule.RequiredPermissions) == 0 {
			if slices.Contains(rule.FallbackRoles, role) {
				allowed = append(allowed, rule.ModuleKey)
			}
			continue
		}
		if rule.MatchMode == "all" {
			allMatch := true
			for _, p := range rule.RequiredPermissions {
				if !hasPerm(p) {
					allMatch = false
					break
				}
			}
			if allMatch {
				allowed = append(allowed, rule.ModuleKey)
			}
		} else {
			for _, p := range rule.RequiredPermissions {
				if hasPerm(p) {
					allowed = append(allowed, rule.ModuleKey)
					break
				}
			}
		}
	}

	// Ensure attendance tab is included for users with employee/attendance view access
	if !slices.Contains(allowed, "attendance") &&
		(hasWildcard || hasPerm("attendance:view") || hasPerm("attendance:manage") || hasPerm("employees:view") || hasPerm("employees:manage")) {
		allowed = append(allowed, "attendance")
	}

	return allowed, nil
}

func (s *Service) UpdateAccessRule(ctx context.Context, orgID uuid.UUID, moduleKey string, in UpdateAccessRuleBody) (*ModuleAccessRuleDto, error) {
	def, ok := FindDefaultAccessRule(moduleKey)
	if !ok || moduleKey == "platformOrgs" {
		return nil, httpx.BadRequest("INVALID_MODULE_KEY", fmt.Sprintf("Invalid or locked workspace module '%s'", moduleKey))
	}

	cleaned := dedupeStrings(in.RequiredPermissions)
	matchMode := in.MatchMode
	if matchMode != "all" {
		matchMode = "any"
	}

	existing, err := s.queries.GetOrgModuleAccessRule(ctx, sqlc.GetOrgModuleAccessRuleParams{
		OrgID:     &orgID,
		ModuleKey: moduleKey,
	})
	if err == nil {
		if updErr := s.queries.UpdateOrgModuleAccessRule(ctx, sqlc.UpdateOrgModuleAccessRuleParams{
			ID:                  existing.ID,
			Mode:                in.Mode,
			RequiredPermissions: cleaned,
			MatchMode:           matchMode,
		}); updErr != nil {
			return nil, fmt.Errorf("updating module access rule: %w", updErr)
		}
	} else if errors.Is(err, pgx.ErrNoRows) {
		if insErr := s.queries.InsertOrgModuleAccessRule(ctx, sqlc.InsertOrgModuleAccessRuleParams{
			OrgID:               &orgID,
			ModuleKey:           moduleKey,
			Mode:                in.Mode,
			RequiredPermissions: cleaned,
			MatchMode:           matchMode,
			FallbackRoles:       def.FallbackRoles,
		}); insErr != nil {
			return nil, fmt.Errorf("inserting module access rule: %w", insErr)
		}
	} else {
		return nil, err
	}

	if s.cache != nil {
		s.cache.Delete(ctx, accessRulesCacheKey(&orgID))
	}

	all, err := s.ListAccessRules(ctx, &orgID)
	if err != nil {
		return nil, err
	}
	for _, r := range all {
		if r.ModuleKey == moduleKey {
			return &r, nil
		}
	}
	return nil, httpx.NotFound("Access rule not found")
}

func (s *Service) ResetAccessRules(ctx context.Context, orgID uuid.UUID) ([]ModuleAccessRuleDto, error) {
	if err := s.queries.ResetOrgModuleAccessRules(ctx, &orgID); err != nil {
		return nil, fmt.Errorf("resetting module access rules: %w", err)
	}
	if s.cache != nil {
		s.cache.Delete(ctx, accessRulesCacheKey(&orgID))
	}
	return s.ListAccessRules(ctx, &orgID)
}

func (s *Service) ListRoles(ctx context.Context, orgID uuid.UUID) ([]RoleDto, error) {
	g, gctx := errgroup.WithContext(ctx)
	var (
		userCounts []sqlc.ListOrgRoleUserCountsRow
		orgRoles   []sqlc.Role
		rolePerms  []sqlc.ListOrgRolePermissionsRow
		allPerms   []sqlc.Permission
	)

	g.Go(func() error {
		var err error
		userCounts, err = s.queries.ListOrgRoleUserCounts(gctx, &orgID)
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
	g.Go(func() error {
		var err error
		allPerms, err = s.queries.ListAllPermissions(gctx)
		return err
	})

	if err := g.Wait(); err != nil {
		return nil, fmt.Errorf("loading organization roles: %w", err)
	}

	countByRole := make(map[uuid.UUID]int32, len(userCounts))
	for _, uc := range userCounts {
		countByRole[uc.RoleID] = uc.UserCount
	}

	permsByRole := make(map[uuid.UUID][]string, len(orgRoles))
	for _, rp := range rolePerms {
		permsByRole[rp.RoleID] = append(permsByRole[rp.RoleID], rp.PermissionCode)
	}

	var catalogCodes []string
	if len(allPerms) > 0 {
		catalogCodes = make([]string, 0, len(allPerms))
		for _, p := range allPerms {
			catalogCodes = append(catalogCodes, p.Code)
		}
	} else {
		catalogCodes = make([]string, 0, len(DefaultPermissions))
		for _, p := range DefaultPermissions {
			catalogCodes = append(catalogCodes, p.Code)
		}
	}

	out := make([]RoleDto, 0, len(orgRoles))
	for _, r := range orgRoles {
		perms := permsByRole[r.ID]
		if perms == nil {
			perms = []string{}
		}
		flags := make(map[string]int, len(catalogCodes))
		for _, code := range catalogCodes {
			if slices.Contains(perms, code) {
				flags[code] = 1
			} else {
				flags[code] = 0
			}
		}
		out = append(out, RoleDto{
			ID:              r.ID.String(),
			OrgID:           orgID.String(),
			Name:            r.Name,
			Description:     r.Description,
			RankLevel:       r.RankLevel,
			IsSystemDefault: r.IsSystemDefault,
			Permissions:     perms,
			PermissionFlags: flags,
			UserCount:       countByRole[r.ID],
			CreatedAt:       r.CreatedAt,
			UpdatedAt:       r.UpdatedAt,
		})
	}
	return out, nil
}

func (s *Service) CreateRole(ctx context.Context, orgID uuid.UUID, in CreateRoleBody) (*RoleDto, error) {
	name := strings.TrimSpace(in.Name)
	if name == "" {
		return nil, httpx.ValidationError("Role name is required")
	}

	cleanedPerms := dedupeStrings(in.Permissions)
	var descPtr *string
	if in.Description != nil && strings.TrimSpace(*in.Description) != "" {
		d := strings.TrimSpace(*in.Description)
		descPtr = &d
	}

	var created sqlc.Role
	err := database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		rank := int32(10)
		if in.RankLevel != nil {
			rank = *in.RankLevel
		} else {
			maxRank, err := qtx.GetMaxOrgRoleRank(ctx, &orgID)
			if err != nil {
				return err
			}
			rank = maxRank + 1
		}

		var err error
		created, err = qtx.InsertOrgRole(ctx, sqlc.InsertOrgRoleParams{
			OrgID:       &orgID,
			Name:        name,
			Description: descPtr,
			RankLevel:   rank,
		})
		if err != nil {
			return fmt.Errorf("inserting role: %w", err)
		}

		for _, code := range cleanedPerms {
			if err := qtx.InsertRolePermission(ctx, sqlc.InsertRolePermissionParams{
				RoleID:         created.ID,
				PermissionCode: code,
			}); err != nil {
				return fmt.Errorf("linking role permission %s: %w", code, err)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	return &RoleDto{
		ID:              created.ID.String(),
		OrgID:           orgID.String(),
		Name:            created.Name,
		Description:     created.Description,
		RankLevel:       created.RankLevel,
		IsSystemDefault: created.IsSystemDefault,
		Permissions:     cleanedPerms,
		UserCount:       0,
		CreatedAt:       created.CreatedAt,
		UpdatedAt:       created.UpdatedAt,
	}, nil
}

func (s *Service) UpdateRole(ctx context.Context, orgID, roleID uuid.UUID, in UpdateRoleBody) (*RoleDto, error) {
	existing, err := s.queries.GetOrgRoleByID(ctx, sqlc.GetOrgRoleByIDParams{
		ID:    roleID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Role not found")
		}
		return nil, err
	}

	isRankOnly := in.RankLevel != nil && in.Name == nil && in.Description == nil && in.Permissions == nil
	if existing.Name == "Organization Administrator" && !isRankOnly {
		return nil, httpx.BadRequest("SYSTEM_ROLE_PROTECTED", "Organization Administrator role permissions cannot be modified")
	}

	name := existing.Name
	if in.Name != nil && strings.TrimSpace(*in.Name) != "" {
		name = strings.TrimSpace(*in.Name)
	}
	desc := existing.Description
	if in.Description != nil {
		t := strings.TrimSpace(*in.Description)
		desc = &t
	}
	rank := existing.RankLevel
	if in.RankLevel != nil {
		rank = *in.RankLevel
	}

	var updated sqlc.Role
	var assignedPerms []string

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		var txErr error
		updated, txErr = qtx.UpdateOrgRole(ctx, sqlc.UpdateOrgRoleParams{
			ID:          roleID,
			OrgID:       &orgID,
			Name:        name,
			Description: desc,
			RankLevel:   rank,
		})
		if txErr != nil {
			return txErr
		}

		if in.Permissions != nil {
			if txErr = qtx.DeleteRolePermissionsByRoleID(ctx, roleID); txErr != nil {
				return txErr
			}
			for _, code := range dedupeStrings(*in.Permissions) {
				if txErr = qtx.InsertRolePermission(ctx, sqlc.InsertRolePermissionParams{
					RoleID:         roleID,
					PermissionCode: code,
				}); txErr != nil {
					return txErr
				}
			}
		}

		assignedPerms, txErr = qtx.ListRolePermissionCodes(ctx, roleID)
		return txErr
	})
	if err != nil {
		return nil, fmt.Errorf("updating role: %w", err)
	}

	if s.guard != nil {
		s.guard.InvalidateUserPermissions(ctx, "")
	}
	if s.cache != nil {
		s.cache.Delete(ctx, "org_chart:"+orgID.String())
	}

	return &RoleDto{
		ID:              updated.ID.String(),
		OrgID:           orgID.String(),
		Name:            updated.Name,
		Description:     updated.Description,
		RankLevel:       updated.RankLevel,
		IsSystemDefault: updated.IsSystemDefault,
		Permissions:     nonNilSlice(assignedPerms),
		CreatedAt:       updated.CreatedAt,
		UpdatedAt:       updated.UpdatedAt,
	}, nil
}

func (s *Service) DeleteRole(ctx context.Context, orgID, roleID uuid.UUID) (*DeletedRoleDto, error) {
	existing, err := s.queries.GetOrgRoleByID(ctx, sqlc.GetOrgRoleByIDParams{
		ID:    roleID,
		OrgID: &orgID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Role not found")
		}
		return nil, err
	}

	if existing.Name == "Organization Administrator" {
		return nil, httpx.BadRequest("SYSTEM_ROLE_PROTECTED", "System default administrator role cannot be deleted")
	}

	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		qtx := s.queries.WithTx(tx)
		if err := qtx.ClearUsersPrimaryRoleID(ctx, &roleID); err != nil {
			return err
		}
		return qtx.DeleteOrgRole(ctx, sqlc.DeleteOrgRoleParams{
			ID:    roleID,
			OrgID: &orgID,
		})
	})
	if err != nil {
		return nil, fmt.Errorf("deleting role: %w", err)
	}

	if s.guard != nil {
		s.guard.InvalidateUserPermissions(ctx, "")
	}
	if s.cache != nil {
		s.cache.Delete(ctx, "org_chart:"+orgID.String())
	}

	return &DeletedRoleDto{RoleID: roleID.String()}, nil
}

func dedupeStrings(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			continue
		}
		if _, ok := seen[trimmed]; !ok {
			seen[trimmed] = struct{}{}
			out = append(out, trimmed)
		}
	}
	return out
}

func nonNilSlice(in []string) []string {
	if in == nil {
		return []string{}
	}
	return slices.Clone(in)
}
