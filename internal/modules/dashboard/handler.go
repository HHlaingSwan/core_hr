package dashboard

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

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

	huma.Register(api, huma.Operation{
		OperationID: "getDashboardSummary",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/summary",
		Summary:     "Single-CTE role-scoped dashboard KPI snapshot, queues, and holidays (Web & Mobile)",
		Tags:        []string{"Dashboard"},
		Security:    sec,
	}, func(ctx context.Context, _ *GetSummaryInput) (*GetSummaryOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.GetSummary(ctx, caller)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetSummaryOutput{Body: httpx.Response[DashboardSummaryDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "getDashboardAnalytics",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/analytics",
		Summary:     "Multi-day attendance trend and department presence breakdown",
		Tags:        []string{"Dashboard"},
		Security:    sec,
	}, func(ctx context.Context, input *GetAnalyticsInput) (*GetAnalyticsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.GetAnalytics(ctx, caller, input.Range)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetAnalyticsOutput{Body: httpx.Response[DashboardAnalyticsDto]{Data: *res}}, nil
	})
}
