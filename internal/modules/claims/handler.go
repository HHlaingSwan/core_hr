package claims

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
	approveRoles := []string{"admin", "hr", "manager", "payroll", "finance", "c_level"}

	huma.Register(api, huma.Operation{
		OperationID: "listMyClaims",
		Method:      http.MethodGet,
		Path:        "/api/v1/claims/me",
		Summary:     "List caller's personal expense claims (paginated)",
		Tags:        []string{"Claims"},
		Security:    sec,
	}, func(ctx context.Context, input *ListMyClaimsInput) (*ListClaimsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListMyClaims(ctx, caller, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListClaimsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listOrgClaims",
		Method:      http.MethodGet,
		Path:        "/api/v1/claims",
		Summary:     "List team or organization expense claims for review and reimbursement (claims:approve)",
		Tags:        []string{"Claims"},
		Security:    sec,
	}, func(ctx context.Context, input *ListOrgClaimsInput) (*ListClaimsOutput, error) {
		caller, err := h.guard.Authorize(ctx, approveRoles, []string{"claims:approve", "claims:view"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListOrgClaims(ctx, caller, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListClaimsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createClaim",
		Method:        http.MethodPost,
		Path:          "/api/v1/claims",
		Summary:       "Submit a new expense reimbursement claim in MMK",
		Tags:          []string{"Claims"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateClaimInput) (*SingleClaimOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.CreateClaim(ctx, caller, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &SingleClaimOutput{Body: httpx.Response[ClaimDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reviewClaim",
		Method:      http.MethodPost,
		Path:        "/api/v1/claims/{id}/review",
		Summary:     "Approve, reject, or reimburse an expense claim with transactional anti-self-approval",
		Tags:        []string{"Claims"},
		Security:    sec,
	}, func(ctx context.Context, input *ReviewClaimInput) (*SingleClaimOutput, error) {
		caller, err := h.guard.Authorize(ctx, approveRoles, []string{"claims:approve"})
		if err != nil {
			return nil, err
		}
		claimUUID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid claim UUID")
		}
		res, err := h.svc.ReviewClaim(ctx, caller, claimUUID, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &SingleClaimOutput{Body: httpx.Response[ClaimDto]{Data: *res}}, nil
	})
}
