package organization

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
)

type Handler struct {
	svc   *Service
	guard *middleware.Guard
}

func NewHandler(svc *Service, guard *middleware.Guard) *Handler {
	return &Handler{svc: svc, guard: guard}
}

func (h *Handler) RegisterRoutes(api huma.API) {
	sec := []map[string][]string{{"bearerAuth": {}}}
	shiftRoles := []string{"admin", "hr", "c_level"}
	empRoles := []string{"admin", "hr", "c_level"}

	huma.Register(api, huma.Operation{
		OperationID: "getOrganizationTree",
		Method:      http.MethodGet,
		Path:        "/api/v1/organization/tree",
		Summary:     "Fetch cached active organization reporting tree",
		Tags:        []string{"Organization"},
		Security:    sec,
	}, func(ctx context.Context, _ *GetOrgTreeInput) (*GetOrgTreeOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		nodes, err := h.svc.GetOrgTree(ctx, orgID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetOrgTreeOutput{Body: httpx.Response[[]OrgTreeNodeDto]{Data: nodes}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "getOrgAttendanceSettings",
		Method:      http.MethodGet,
		Path:        "/api/v1/organization/attendance-settings",
		Summary:     "Fetch organization GPS and Wi-Fi IP verification settings",
		Tags:        []string{"Organization"},
		Security:    sec,
	}, func(ctx context.Context, _ *GetAttendanceSettingsInput) (*GetAttendanceSettingsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.GetAttendanceSettings(ctx, orgID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetAttendanceSettingsOutput{Body: httpx.Response[AttendanceSettingsDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateOrgAttendanceSettings",
		Method:      http.MethodPatch,
		Path:        "/api/v1/organization/attendance-settings",
		Summary:     "Update organization GPS and Wi-Fi IP verification settings",
		Tags:        []string{"Organization"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateAttendanceSettingsInput) (*UpdateAttendanceSettingsOutput, error) {
		caller, err := h.guard.Authorize(ctx, shiftRoles, []string{"shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.UpdateAttendanceSettings(ctx, orgID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateAttendanceSettingsOutput{Body: httpx.Response[AttendanceSettingsDto]{Data: *res}}, nil
	})

	// --- Office Branches ---

	huma.Register(api, huma.Operation{
		OperationID: "listBranches",
		Method:      http.MethodGet,
		Path:        "/api/v1/branches",
		Summary:     "List organization office locations and geofences",
		Tags:        []string{"Branches"},
		Security:    sec,
	}, func(ctx context.Context, input *ListBranchesInput) (*ListBranchesOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListBranches(ctx, orgID, input.IncludeInactive)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListBranchesOutput{Body: httpx.Response[[]BranchDto]{Data: res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createBranch",
		Method:        http.MethodPost,
		Path:          "/api/v1/branches",
		Summary:       "Create a new office branch and geofence",
		Tags:          []string{"Branches"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateBranchInput) (*CreateBranchOutput, error) {
		caller, err := h.guard.Authorize(ctx, shiftRoles, []string{"shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CreateBranch(ctx, orgID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &CreateBranchOutput{Body: httpx.Response[BranchDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateBranch",
		Method:      http.MethodPatch,
		Path:        "/api/v1/branches/{id}",
		Summary:     "Update an office branch or geofence",
		Tags:        []string{"Branches"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateBranchInput) (*UpdateBranchOutput, error) {
		caller, err := h.guard.Authorize(ctx, shiftRoles, []string{"shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		branchID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid branch ID")
		}
		res, err := h.svc.UpdateBranch(ctx, orgID, branchID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateBranchOutput{Body: httpx.Response[BranchDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deleteBranch",
		Method:      http.MethodDelete,
		Path:        "/api/v1/branches/{id}",
		Summary:     "Soft-deactivate an office branch",
		Tags:        []string{"Branches"},
		Security:    sec,
	}, func(ctx context.Context, input *DeleteBranchInput) (*DeleteBranchOutput, error) {
		caller, err := h.guard.Authorize(ctx, shiftRoles, []string{"shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		branchID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid branch ID")
		}
		res, err := h.svc.DeactivateBranch(ctx, orgID, branchID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &DeleteBranchOutput{Body: httpx.Response[httpx.DeletedIDDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resolveBranchMapLink",
		Method:      http.MethodPost,
		Path:        "/api/v1/branches/resolve-map-link",
		Summary:     "Resolve an HTTPS Google Maps URL into latitude and longitude (SSRF-safe)",
		Tags:        []string{"Branches"},
		Security:    sec,
	}, func(ctx context.Context, input *ResolveMapLinkInput) (*ResolveMapLinkOutput, error) {
		if _, err := h.guard.Authorize(ctx, shiftRoles, []string{"shifts:manage"}); err != nil {
			return nil, err
		}
		res, err := h.svc.ResolveMapLink(ctx, input.Body.URL)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ResolveMapLinkOutput{Body: httpx.Response[ResolvedMapLinkDto]{Data: *res}}, nil
	})

	// --- Departments ---

	huma.Register(api, huma.Operation{
		OperationID: "listDepartments",
		Method:      http.MethodGet,
		Path:        "/api/v1/departments",
		Summary:     "List organization departments",
		Tags:        []string{"Departments"},
		Security:    sec,
	}, func(ctx context.Context, _ *ListDepartmentsInput) (*ListDepartmentsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListDepartments(ctx, orgID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListDepartmentsOutput{Body: httpx.Response[[]DepartmentDto]{Data: res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createDepartment",
		Method:        http.MethodPost,
		Path:          "/api/v1/departments",
		Summary:       "Create a department assigned to an office branch",
		Tags:          []string{"Departments"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateDepartmentInput) (*CreateDepartmentOutput, error) {
		caller, err := h.guard.Authorize(ctx, empRoles, []string{"employees:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CreateDepartment(ctx, orgID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &CreateDepartmentOutput{Body: httpx.Response[DepartmentDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateDepartment",
		Method:      http.MethodPatch,
		Path:        "/api/v1/departments/{id}",
		Summary:     "Update a department and synchronize member department names",
		Tags:        []string{"Departments"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateDepartmentInput) (*UpdateDepartmentOutput, error) {
		caller, err := h.guard.Authorize(ctx, empRoles, []string{"employees:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		deptID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid department ID")
		}
		res, err := h.svc.UpdateDepartment(ctx, orgID, deptID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateDepartmentOutput{Body: httpx.Response[DepartmentDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deleteDepartment",
		Method:      http.MethodDelete,
		Path:        "/api/v1/departments/{id}",
		Summary:     "Delete a department and detach assigned employees transactionally",
		Tags:        []string{"Departments"},
		Security:    sec,
	}, func(ctx context.Context, input *DeleteDepartmentInput) (*DeleteDepartmentOutput, error) {
		caller, err := h.guard.Authorize(ctx, empRoles, []string{"employees:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		deptID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid department ID")
		}
		res, err := h.svc.DeleteDepartment(ctx, orgID, deptID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &DeleteDepartmentOutput{Body: httpx.Response[httpx.DeletedIDDto]{Data: *res}}, nil
	})
}
