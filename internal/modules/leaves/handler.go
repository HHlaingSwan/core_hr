package leaves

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
	policyRoles := []string{"admin", "hr", "c_level"}

	huma.Register(api, huma.Operation{
		OperationID: "getMyLeaveBalances",
		Method:      http.MethodGet,
		Path:        "/api/v1/leaves/balances",
		Summary:     "Fetch authenticated employee's current-year leave balances",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, _ *GetMyBalancesInput) (*GetMyBalancesOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.GetMyBalances(ctx, caller.UserID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetMyBalancesOutput{Body: httpx.Response[[]LeaveBalanceDto]{Data: res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listMyLeaveRequests",
		Method:      http.MethodGet,
		Path:        "/api/v1/leaves/me",
		Summary:     "Paginated list of authenticated employee's own leave requests",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, input *ListMyLeavesInput) (*ListMyLeavesOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListMyRequests(ctx, caller.UserID, input.Limit, input.Offset)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListMyLeavesOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createLeaveRequest",
		Method:        http.MethodPost,
		Path:          "/api/v1/leaves",
		Summary:       "Submit a new leave request with holiday exclusion and balance reservation",
		Tags:          []string{"Leaves"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateLeaveInput) (*CreateLeaveOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CreateRequest(ctx, caller, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &CreateLeaveOutput{Body: httpx.Response[LeaveRequestDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listLeavePolicies",
		Method:      http.MethodGet,
		Path:        "/api/v1/leaves/policies",
		Summary:     "Fetch organization leave policies",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, _ *ListPoliciesInput) (*ListPoliciesOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListPolicies(ctx, orgID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListPoliciesOutput{Body: httpx.Response[[]LeavePolicyDto]{Data: res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateLeavePolicies",
		Method:      http.MethodPut,
		Path:        "/api/v1/leaves/policies",
		Summary:     "Update organization leave policies",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdatePoliciesInput) (*UpdatePoliciesOutput, error) {
		caller, err := h.guard.Authorize(ctx, policyRoles, []string{"leaves:override", "employees:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.UpdatePolicies(ctx, orgID, input.Body.Policies)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdatePoliciesOutput{Body: httpx.Response[[]LeavePolicyDto]{Data: res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listPublicHolidays",
		Method:      http.MethodGet,
		Path:        "/api/v1/leaves/holidays",
		Summary:     "List organization and branch public holidays",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, input *ListHolidaysInput) (*ListHolidaysOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListHolidays(ctx, orgID, input.Year, input.BranchID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListHolidaysOutput{Body: httpx.Response[[]HolidayDto]{Data: res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createPublicHoliday",
		Method:        http.MethodPost,
		Path:          "/api/v1/leaves/holidays",
		Summary:       "Create a public or branch-specific holiday",
		Tags:          []string{"Leaves"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateHolidayInput) (*CreateHolidayOutput, error) {
		caller, err := h.guard.Authorize(ctx, policyRoles, []string{"leaves:override", "employees:manage", "shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CreateHoliday(ctx, orgID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &CreateHolidayOutput{Body: httpx.Response[HolidayDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updatePublicHoliday",
		Method:      http.MethodPut,
		Path:        "/api/v1/leaves/holidays/{id}",
		Summary:     "Update a public or branch-specific holiday",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateHolidayInput) (*UpdateHolidayOutput, error) {
		caller, err := h.guard.Authorize(ctx, policyRoles, []string{"leaves:override", "employees:manage", "shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		holidayID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid holiday ID")
		}
		res, err := h.svc.UpdateHoliday(ctx, orgID, holidayID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateHolidayOutput{Body: httpx.Response[HolidayDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deletePublicHoliday",
		Method:      http.MethodDelete,
		Path:        "/api/v1/leaves/holidays/{id}",
		Summary:     "Delete a public holiday",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, input *DeleteHolidayInput) (*DeleteHolidayOutput, error) {
		caller, err := h.guard.Authorize(ctx, policyRoles, []string{"leaves:override", "employees:manage", "shifts:manage"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		holidayID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid holiday ID")
		}
		res, err := h.svc.DeleteHoliday(ctx, orgID, holidayID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &DeleteHolidayOutput{Body: httpx.Response[httpx.DeletedIDDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listLeaveRecords",
		Method:      http.MethodGet,
		Path:        "/api/v1/leaves/records",
		Summary:     "List organization-wide employee leave records and remaining leave quotas",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, input *ListLeaveRecordsInput) (*ListLeaveRecordsOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{}, []string{"leaves:records"})
		if err != nil {
			return nil, err
		}
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListRecords(ctx, orgID, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListLeaveRecordsOutput{Body: httpx.Response[LeaveRecordsPayloadDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "getLeaveRequest",
		Method:      http.MethodGet,
		Path:        "/api/v1/leaves/{id}",
		Summary:     "Fetch single leave request detail and approval audit timeline",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, input *GetLeaveDetailInput) (*GetLeaveDetailOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		reqID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid leave request ID")
		}
		res, err := h.svc.GetDetail(ctx, caller, reqID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetLeaveDetailOutput{Body: httpx.Response[LeaveRequestDetailDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reviewLeaveRequest",
		Method:      http.MethodPost,
		Path:        "/api/v1/leaves/{id}/review",
		Summary:     "Approve or reject a leave request transactionally with row-level locking",
		Tags:        []string{"Leaves"},
		Security:    sec,
	}, func(ctx context.Context, input *ReviewLeaveInput) (*ReviewLeaveOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		reqID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid leave request ID")
		}
		res, err := h.svc.ReviewRequest(ctx, caller, reqID, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ReviewLeaveOutput{Body: httpx.Response[ReviewLeaveResultDto]{Data: *res}}, nil
	})
}
