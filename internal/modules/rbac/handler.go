package rbac

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/HHlaingSwan/core_hr/internal/modules/auth"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
)

func encodeAccessRule(r ModuleAccessRuleDto) ModuleAccessRuleDto {
	r.RequiredPermissions = auth.EncodePermissions(r.RequiredPermissions)
	return r
}

func encodeAccessRules(rules []ModuleAccessRuleDto) []ModuleAccessRuleDto {
	out := make([]ModuleAccessRuleDto, len(rules))
	for i, r := range rules {
		out[i] = encodeAccessRule(r)
	}
	return out
}

func encodeRole(r RoleDto) RoleDto {
	r.Permissions = auth.EncodePermissions(r.Permissions)
	r.PermissionFlags = auth.EncodePermissionFlags(r.PermissionFlags)
	return r
}

func encodeRoles(roles []RoleDto) []RoleDto {
	out := make([]RoleDto, len(roles))
	for i, r := range roles {
		out[i] = encodeRole(r)
	}
	return out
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

	// --- Permissions Catalog ---

	huma.Register(api, huma.Operation{
		OperationID: "listPermissions",
		Method:      http.MethodGet,
		Path:        "/api/v1/rbac/permissions",
		Summary:     "Fetch permission catalog and grouped module map",
		Tags:        []string{"RBAC"},
		Security:    sec,
	}, func(ctx context.Context, _ *ListPermissionsInput) (*ListPermissionsOutput, error) {
		if _, err := h.guard.Authorize(ctx, nil, []string{"roles:view", "roles:manage"}); err != nil {
			return nil, err
		}
		res, err := h.svc.ListPermissions(ctx)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListPermissionsOutput{Body: httpx.Response[PermissionsCatalogDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createPermission",
		Method:        http.MethodPost,
		Path:          "/api/v1/rbac/permissions",
		Summary:       "Create a custom permission code",
		Tags:          []string{"RBAC"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreatePermissionInput) (*CreatePermissionOutput, error) {
		if _, err := h.guard.Authorize(ctx, []string{"admin"}, []string{"roles:manage"}); err != nil {
			return nil, err
		}
		res, err := h.svc.CreatePermission(ctx, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &CreatePermissionOutput{Body: httpx.Response[PermissionDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deletePermission",
		Method:      http.MethodDelete,
		Path:        "/api/v1/rbac/permissions/{code}",
		Summary:     "Delete a custom permission code and strip role/rule references",
		Tags:        []string{"RBAC"},
		Security:    sec,
	}, func(ctx context.Context, input *DeletePermissionInput) (*DeletePermissionOutput, error) {
		if _, err := h.guard.Authorize(ctx, []string{"admin"}, []string{"roles:manage"}); err != nil {
			return nil, err
		}
		res, err := h.svc.DeletePermission(ctx, input.Code)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &DeletePermissionOutput{Body: httpx.Response[DeletedCodeDto]{Data: *res}}, nil
	})

	// --- Module Access Rules ---

	huma.Register(api, huma.Operation{
		OperationID: "getMyAllowedTabs",
		Method:      http.MethodGet,
		Path:        "/api/v1/rbac/my-tabs",
		Summary:     "List allowed workspace sidebar tabs for the authenticated caller",
		Tags:        []string{"RBAC"},
		Security:    sec,
	}, func(ctx context.Context, _ *MyTabsInput) (*MyTabsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		eff, err := h.guard.ResolveEffectivePermissions(ctx, caller.UserID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		tabs, err := h.svc.ListAllowedTabsForUser(ctx, caller.OrgID, eff)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &MyTabsOutput{Body: httpx.Response[MyTabsDto]{Data: MyTabsDto{AllowedTabs: tabs}}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listAccessRules",
		Method:      http.MethodGet,
		Path:        "/api/v1/rbac/access-rules",
		Summary:     "List effective workspace module access rules for caller organization (Admin/RBAC only)",
		Tags:        []string{"RBAC"},
		Security:    sec,
	}, func(ctx context.Context, _ *ListAccessRulesInput) (*ListAccessRulesOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin", "superadmin"}, []string{"roles:view", "roles:manage"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListAccessRules(ctx, caller.OrgID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListAccessRulesOutput{Body: httpx.Response[[]ModuleAccessRuleDto]{Data: encodeAccessRules(res)}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateAccessRule",
		Method:      http.MethodPut,
		Path:        "/api/v1/rbac/access-rules/{moduleKey}",
		Summary:     "Override workspace module access rule for organization",
		Tags:        []string{"RBAC"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateAccessRuleInput) (*UpdateAccessRuleOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin"}, []string{"roles:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		body := input.Body
		body.RequiredPermissions = auth.DecodePermissions(body.RequiredPermissions)
		res, err := h.svc.UpdateAccessRule(ctx, orgID, input.ModuleKey, body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateAccessRuleOutput{Body: httpx.Response[ModuleAccessRuleDto]{Data: encodeAccessRule(*res)}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resetAccessRules",
		Method:      http.MethodPost,
		Path:        "/api/v1/rbac/access-rules/reset",
		Summary:     "Reset organization module access rules back to system defaults",
		Tags:        []string{"RBAC"},
		Security:    sec,
	}, func(ctx context.Context, _ *ResetAccessRulesInput) (*ResetAccessRulesOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin"}, []string{"roles:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ResetAccessRules(ctx, orgID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ResetAccessRulesOutput{Body: httpx.Response[[]ModuleAccessRuleDto]{Data: encodeAccessRules(res)}}, nil
	})

	// --- Organization Roles ---

	huma.Register(api, huma.Operation{
		OperationID: "listRoles",
		Method:      http.MethodGet,
		Path:        "/api/v1/rbac/roles",
		Summary:     "List organization security roles with permissions and user counts",
		Tags:        []string{"RBAC"},
		Security:    sec,
	}, func(ctx context.Context, _ *ListRolesInput) (*ListRolesOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin", "hr", "director", "c_level"}, []string{"roles:view"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListRoles(ctx, orgID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListRolesOutput{Body: httpx.Response[[]RoleDto]{Data: encodeRoles(res)}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createRole",
		Method:        http.MethodPost,
		Path:          "/api/v1/rbac/roles",
		Summary:       "Create a custom security role",
		Tags:          []string{"RBAC"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateRoleInput) (*CreateRoleOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin"}, []string{"roles:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		body := input.Body
		body.Permissions = auth.DecodePermissions(body.Permissions)
		res, err := h.svc.CreateRole(ctx, orgID, body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &CreateRoleOutput{Body: httpx.Response[RoleDto]{Data: encodeRole(*res)}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateRole",
		Method:      http.MethodPatch,
		Path:        "/api/v1/rbac/roles/{id}",
		Summary:     "Update a security role and its permission assignments",
		Tags:        []string{"RBAC"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateRoleInput) (*UpdateRoleOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin"}, []string{"roles:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		roleID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid role ID")
		}
		body := input.Body
		if body.Permissions != nil {
			decoded := auth.DecodePermissions(*body.Permissions)
			body.Permissions = &decoded
		}
		res, err := h.svc.UpdateRole(ctx, orgID, roleID, body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateRoleOutput{Body: httpx.Response[RoleDto]{Data: encodeRole(*res)}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deleteRole",
		Method:      http.MethodDelete,
		Path:        "/api/v1/rbac/roles/{id}",
		Summary:     "Delete a custom security role",
		Tags:        []string{"RBAC"},
		Security:    sec,
	}, func(ctx context.Context, input *DeleteRoleInput) (*DeleteRoleOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin"}, []string{"roles:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		roleID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid role ID")
		}
		res, err := h.svc.DeleteRole(ctx, orgID, roleID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &DeleteRoleOutput{Body: httpx.Response[DeletedRoleDto]{Data: *res}}, nil
	})
}
