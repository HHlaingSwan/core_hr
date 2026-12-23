package rbac

import (
	"time"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

// --- 1. Permissions Catalog (/api/v1/rbac/permissions) ---

type PermissionDto struct {
	ID          string    `json:"id"`
	Code        string    `json:"code"`
	Name        string    `json:"name"`
	Description string    `json:"description"`
	Module      string    `json:"module"`
	IsSystem    bool      `json:"isSystem"`
	CreatedAt   time.Time `json:"createdAt"`
}

type PermissionsCatalogDto struct {
	Permissions []PermissionDto            `json:"permissions"`
	Grouped     map[string][]PermissionDto `json:"grouped"`
}

type ListPermissionsInput struct{}

type ListPermissionsOutput struct {
	Body httpx.Response[PermissionsCatalogDto]
}

type CreatePermissionBody struct {
	Code        string  `json:"code" minLength:"3" maxLength:"80" doc:"module:action lowercase format"`
	Name        string  `json:"name" minLength:"1" maxLength:"120"`
	Module      string  `json:"module" minLength:"1" maxLength:"40"`
	Description *string `json:"description,omitempty" maxLength:"300"`
}

type CreatePermissionInput struct {
	Body CreatePermissionBody
}

type CreatePermissionOutput struct {
	Body httpx.Response[PermissionDto]
}

type DeletePermissionInput struct {
	Code string `path:"code"`
}

type DeletedCodeDto struct {
	Code string `json:"code"`
}

type DeletePermissionOutput struct {
	Body httpx.Response[DeletedCodeDto]
}

// --- 2. Module Access Rules (/api/v1/rbac/access-rules) ---

type ModuleAccessRuleDto struct {
	ModuleKey           string   `json:"moduleKey"`
	Mode                string   `json:"mode" enum:"platform,baseline,gated,disabled"`
	RequiredPermissions []string `json:"requiredPermissions"`
	MatchMode           string   `json:"matchMode" enum:"any,all"`
	FallbackRoles       []string `json:"fallbackRoles"`
	IsOverridden        bool     `json:"isOverridden"`
}

type ListAccessRulesInput struct{}

type ListAccessRulesOutput struct {
	Body httpx.Response[[]ModuleAccessRuleDto]
}

type MyTabsDto struct {
	AllowedTabs []string `json:"allowedTabs"`
}

type MyTabsInput struct{}

type MyTabsOutput struct {
	Body httpx.Response[MyTabsDto]
}

type UpdateAccessRuleBody struct {
	Mode                string   `json:"mode" enum:"baseline,gated,disabled"`
	RequiredPermissions []string `json:"requiredPermissions"`
	MatchMode           string   `json:"matchMode" default:"any" enum:"any,all"`
}

type UpdateAccessRuleInput struct {
	ModuleKey string `path:"moduleKey"`
	Body      UpdateAccessRuleBody
}

type UpdateAccessRuleOutput struct {
	Body httpx.Response[ModuleAccessRuleDto]
}

type ResetAccessRulesInput struct{}

type ResetAccessRulesOutput struct {
	Body httpx.Response[[]ModuleAccessRuleDto]
}

// --- 3. Roles (/api/v1/rbac/roles) ---

type RoleDto struct {
	ID              string         `json:"id"`
	OrgID           string         `json:"orgId"`
	Name            string         `json:"name"`
	Description     *string        `json:"description,omitempty"`
	RankLevel       int32          `json:"rankLevel"`
	IsSystemDefault bool           `json:"isSystemDefault"`
	Permissions     []string       `json:"permissions"`
	PermissionFlags map[string]int `json:"permissionFlags,omitempty"`
	UserCount       int32          `json:"userCount"`
	CreatedAt       time.Time      `json:"createdAt"`
	UpdatedAt       time.Time      `json:"updatedAt"`
}

type ListRolesInput struct{}

type ListRolesOutput struct {
	Body httpx.Response[[]RoleDto]
}

type CreateRoleBody struct {
	Name        string   `json:"name" minLength:"1" maxLength:"100"`
	Description *string  `json:"description,omitempty" maxLength:"300"`
	RankLevel   *int32   `json:"rankLevel,omitempty" minimum:"1" maximum:"999"`
	Permissions []string `json:"permissions"`
}

type CreateRoleInput struct {
	Body CreateRoleBody
}

type CreateRoleOutput struct {
	Body httpx.Response[RoleDto]
}

type UpdateRoleBody struct {
	Name        *string   `json:"name,omitempty" minLength:"1" maxLength:"100"`
	Description *string   `json:"description,omitempty" maxLength:"300"`
	RankLevel   *int32    `json:"rankLevel,omitempty" minimum:"1" maximum:"999"`
	Permissions *[]string `json:"permissions,omitempty"`
}

type UpdateRoleInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateRoleBody
}

type UpdateRoleOutput struct {
	Body httpx.Response[RoleDto]
}

type DeleteRoleInput struct {
	ID string `path:"id" format:"uuid"`
}

type DeletedRoleDto struct {
	RoleID string `json:"roleId"`
}

type DeleteRoleOutput struct {
	Body httpx.Response[DeletedRoleDto]
}
