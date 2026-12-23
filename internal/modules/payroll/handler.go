package payroll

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
	viewRunRoles := []string{"admin", "hr", "finance", "payroll", "director", "c_level"}
	processRoles := []string{"admin", "finance", "payroll", "c_level"}

	huma.Register(api, huma.Operation{
		OperationID: "previewPayrollRun",
		Method:      http.MethodPost,
		Path:        "/api/v1/payroll/runs/preview",
		Summary:     "Calculate live monthly payroll, Myanmar SSB, income tax, overtime, claims, and loans (split from attendance)",
		Tags:        []string{"Payroll"},
		Security:    sec,
	}, func(ctx context.Context, input *PreviewPayrollRunInput) (*PreviewPayrollRunOutput, error) {
		caller, err := h.guard.Authorize(ctx, viewRunRoles, []string{"payroll:process", "employees:salary:view"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.PreviewRun(ctx, caller, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &PreviewPayrollRunOutput{Body: httpx.Response[PayrollPreviewDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listPayRuns",
		Method:      http.MethodGet,
		Path:        "/api/v1/payroll/runs",
		Summary:     "List persisted monthly organization pay runs (paginated)",
		Tags:        []string{"Payroll"},
		Security:    sec,
	}, func(ctx context.Context, input *ListPayRunsInput) (*ListPayRunsOutput, error) {
		caller, err := h.guard.Authorize(ctx, viewRunRoles, []string{"payroll:process", "employees:salary:view"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListRuns(ctx, caller, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListPayRunsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "finalizePayRun",
		Method:        http.MethodPost,
		Path:          "/api/v1/payroll/runs",
		Summary:       "Execute or update a monthly pay run and atomically generate employee payslips and line items",
		Tags:          []string{"Payroll"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *FinalizePayRunInput) (*FinalizePayRunOutput, error) {
		caller, err := h.guard.Authorize(ctx, processRoles, []string{"payroll:process"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.FinalizeRun(ctx, caller, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &FinalizePayRunOutput{Body: httpx.Response[PayRunDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listMyPayslips",
		Method:      http.MethodGet,
		Path:        "/api/v1/payroll/payslips/me",
		Summary:     "List caller's personal payslips (paginated, latest first)",
		Tags:        []string{"Payroll"},
		Security:    sec,
	}, func(ctx context.Context, input *ListMyPayslipsInput) (*ListMyPayslipsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListMyPayslips(ctx, caller, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListMyPayslipsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "getPayslipDetail",
		Method:      http.MethodGet,
		Path:        "/api/v1/payroll/payslips/{id}",
		Summary:     "Get detailed payslip earnings and deductions breakdown (BOLA ownership / payroll:process protected)",
		Tags:        []string{"Payroll"},
		Security:    sec,
	}, func(ctx context.Context, input *GetPayslipDetailInput) (*GetPayslipDetailOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		payslipUUID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid payslip UUID")
		}
		res, err := h.svc.GetPayslipDetail(ctx, caller, payslipUUID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetPayslipDetailOutput{Body: httpx.Response[PayslipDetailDto]{Data: *res}}, nil
	})
}
