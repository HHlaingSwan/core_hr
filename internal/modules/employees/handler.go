package employees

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
	viewRoles := []string{"admin", "hr", "manager", "payroll", "finance", "director", "c_level"}
	manageRoles := []string{"admin", "hr", "c_level"}

	huma.Register(api, huma.Operation{
		OperationID: "listEmployees",
		Method:      http.MethodGet,
		Path:        "/api/v1/employees",
		Summary:     "Paginated admin employee summary list (zero salary/bank PII)",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *ListEmployeesInput) (*ListEmployeesOutput, error) {
		caller, err := h.guard.Authorize(ctx, viewRoles, []string{"employees:view", "employees:manage"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListEmployees(ctx, caller, *input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListEmployeesOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listEmployeeDirectory",
		Method:      http.MethodGet,
		Path:        "/api/v1/employees/directory",
		Summary:     "Peer organization contact directory with scoped live presence",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *ListDirectoryInput) (*ListDirectoryOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListDirectory(ctx, caller, *input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListDirectoryOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createEmployee",
		Method:        http.MethodPost,
		Path:          "/api/v1/employees",
		Summary:       "Provision a new employee with initial shift and leave balances",
		Tags:          []string{"Employees"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateEmployeeInput) (*CreateEmployeeOutput, error) {
		caller, err := h.guard.Authorize(ctx, manageRoles, []string{"employees:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CreateEmployee(ctx, orgID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &CreateEmployeeOutput{Body: httpx.Response[ProvisionedEmployeeResult]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "bulkImportEmployees",
		Method:        http.MethodPost,
		Path:          "/api/v1/employees/bulk-import",
		Summary:       "Batch import up to 500 employees via high-speed PostgreSQL CopyFrom",
		Tags:          []string{"Employees"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *BulkImportInput) (*BulkImportOutput, error) {
		caller, err := h.guard.Authorize(ctx, manageRoles, []string{"employees:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.BulkImport(ctx, orgID, input.Body.Employees)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &BulkImportOutput{Body: httpx.Response[BulkImportResultDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "getEmployee",
		Method:      http.MethodGet,
		Path:        "/api/v1/employees/{id}",
		Summary:     "Fetch core employee HR profile (compensation separated into /compensation)",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *GetEmployeeInput) (*GetEmployeeOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		res, err := h.svc.GetEmployee(ctx, caller, targetID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetEmployeeOutput{Body: httpx.Response[EmployeeDetailDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateEmployeeProfile",
		Method:      http.MethodPatch,
		Path:        "/api/v1/employees/{id}",
		Summary:     "Update core employee HR profile and organizational placement",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateEmployeeProfileInput) (*UpdateEmployeeProfileOutput, error) {
		caller, err := h.guard.Authorize(ctx, manageRoles, []string{"employees:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		res, err := h.svc.UpdateProfile(ctx, orgID, targetID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateEmployeeProfileOutput{Body: httpx.Response[EmployeeDetailDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "getEmployeeCompensation",
		Method:      http.MethodGet,
		Path:        "/api/v1/employees/{id}/compensation",
		Summary:     "Fetch employee salary, allowances, and bank details",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *GetCompensationInput) (*GetCompensationOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		res, err := h.svc.GetCompensation(ctx, caller, targetID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetCompensationOutput{Body: httpx.Response[EmployeeCompensationDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateEmployeeCompensation",
		Method:      http.MethodPut,
		Path:        "/api/v1/employees/{id}/compensation",
		Summary:     "Update employee base salary, allowance breakdown, and bank details",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateCompensationInput) (*UpdateCompensationOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin", "hr", "payroll", "finance", "c_level"}, []string{"employees:salary:view", "payroll:process"})
		if err != nil {
			return nil, err
		}
		if !caller.IsOrgAdmin && !caller.HasPermission("employees:manage", "payroll:process") {
			return nil, httpx.Forbidden("Access denied: requires 'employees:manage' or 'payroll:process' to edit compensation")
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		res, err := h.svc.UpdateCompensation(ctx, orgID, targetID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateCompensationOutput{Body: httpx.Response[EmployeeCompensationDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateEmployeeAccess",
		Method:      http.MethodPut,
		Path:        "/api/v1/employees/{id}/access",
		Summary:     "Assign RBAC security roles to an employee",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateEmployeeAccessInput) (*UpdateEmployeeAccessOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin"}, []string{"roles:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		res, err := h.svc.UpdateAccess(ctx, orgID, targetID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateEmployeeAccessOutput{Body: httpx.Response[EmployeeAccessResultDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateEmployeeStatus",
		Method:      http.MethodPatch,
		Path:        "/api/v1/employees/{id}/status",
		Summary:     "Suspend, offboard, or reactivate an employee account",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateEmployeeStatusInput) (*UpdateEmployeeStatusOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin", "hr", "c_level"}, []string{"employees:suspend"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		res, err := h.svc.UpdateStatus(ctx, caller.UserID, orgID, targetID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateEmployeeStatusOutput{Body: httpx.Response[EmployeeStatusResultDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deleteEmployee",
		Method:      http.MethodDelete,
		Path:        "/api/v1/employees/{id}",
		Summary:     "Permanently delete an employee account",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *DeleteEmployeeInput) (*DeleteEmployeeOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin", "c_level"}, []string{"employees:delete"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		res, err := h.svc.DeleteEmployee(ctx, caller.UserID, orgID, targetID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &DeleteEmployeeOutput{Body: httpx.Response[DeletedEmployeeDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resetEmployeePassword",
		Method:      http.MethodPost,
		Path:        "/api/v1/employees/{id}/reset-password",
		Summary:     "Reset employee password to a fresh temporary password and revoke active sessions",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *ResetPasswordInput) (*ResetPasswordOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin"}, []string{"employees:reset_password"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		res, err := h.svc.ResetPassword(ctx, orgID, targetID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ResetPasswordOutput{Body: httpx.Response[ResetPasswordResultDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "getEmployeeLeaveBalances",
		Method:      http.MethodGet,
		Path:        "/api/v1/employees/{id}/leave-balances",
		Summary:     "Fetch current-year leave balances for an employee",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *GetLeaveBalancesInput) (*GetLeaveBalancesOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		if caller.UserID != targetID {
			caller, err = h.guard.Authorize(ctx, manageRoles, []string{"employees:manage", "leaves:override", "leaves:records"})
			if err != nil {
				return nil, err
			}
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.GetLeaveBalances(ctx, orgID, targetID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetLeaveBalancesOutput{Body: httpx.Response[[]LeaveBalanceItemDto]{Data: res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateEmployeeLeaveBalances",
		Method:      http.MethodPut,
		Path:        "/api/v1/employees/{id}/leave-balances",
		Summary:     "Atomically update annual leave entitlements for an employee",
		Tags:        []string{"Employees"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateLeaveBalancesInput) (*UpdateLeaveBalancesOutput, error) {
		caller, err := h.guard.Authorize(ctx, manageRoles, []string{"employees:manage", "leaves:override"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		targetID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid employee ID")
		}
		res, err := h.svc.UpdateLeaveBalances(ctx, orgID, targetID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateLeaveBalancesOutput{Body: httpx.Response[[]LeaveBalanceItemDto]{Data: res}}, nil
	})
}
