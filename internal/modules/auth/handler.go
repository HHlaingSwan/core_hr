package auth

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
)

type Handler struct {
	svc *Service
}

func NewHandler(svc *Service) *Handler {
	return &Handler{svc: svc}
}

// RegisterRoutes mounts all /api/v1/auth endpoints onto the Huma OpenAPI 3.1 API router.
func (h *Handler) RegisterRoutes(api huma.API) {
	bearerSecurity := []map[string][]string{{"bearerAuth": {}}}

	huma.Register(api, huma.Operation{
		OperationID:   "registerOrganization",
		Method:        http.MethodPost,
		Path:          "/api/v1/auth/register-org",
		Summary:       "Register a new organization tenant and primary administrator",
		Tags:          []string{"Auth"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *RegisterOrgInput) (*RegisterOrgOutput, error) {
		res, err := h.svc.RegisterOrg(ctx, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &RegisterOrgOutput{Body: httpx.Response[RegisterOrgResult]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "login",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/login",
		Summary:     "Authenticate user credentials and issue access + refresh tokens",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, input *LoginInput) (*LoginOutput, error) {
		res, err := h.svc.Login(ctx, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &LoginOutput{Body: httpx.Response[LoginResult]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "refreshTokens",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/refresh",
		Summary:     "Rotate refresh token and issue a fresh token pair",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, input *RefreshInput) (*RefreshOutput, error) {
		res, err := h.svc.Refresh(ctx, input.Body.RefreshToken)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &RefreshOutput{Body: httpx.Response[TokenPairDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "logout",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/logout",
		Summary:     "Revoke refresh token session(s) in the database",
		Tags:        []string{"Auth"},
	}, func(ctx context.Context, input *LogoutInput) (*LogoutOutput, error) {
		claims, _ := middleware.ClaimsFromContext(ctx)
		res, err := h.svc.Logout(ctx, claims, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &LogoutOutput{Body: httpx.Response[LogoutResult]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "changePassword",
		Method:      http.MethodPost,
		Path:        "/api/v1/auth/change-password",
		Summary:     "Update authenticated user password and revoke prior refresh tokens",
		Tags:        []string{"Auth"},
		Security:    bearerSecurity,
	}, func(ctx context.Context, input *ChangePasswordInput) (*ChangePasswordOutput, error) {
		uid, err := requireCallerUUID(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ChangePassword(ctx, uid, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ChangePasswordOutput{Body: httpx.Response[ChangePasswordResult]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "getMe",
		Method:      http.MethodGet,
		Path:        "/api/v1/auth/me",
		Summary:     "Fetch authenticated user profile (supports ?view=session|full)",
		Tags:        []string{"Auth"},
		Security:    bearerSecurity,
	}, func(ctx context.Context, input *GetMeInput) (*GetMeOutput, error) {
		uid, err := requireCallerUUID(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.GetMe(ctx, uid, input.View)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetMeOutput{Body: httpx.Response[UserProfileDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateMe",
		Method:      http.MethodPatch,
		Path:        "/api/v1/auth/me",
		Summary:     "Self-service update of phone, current address, or avatar URL",
		Tags:        []string{"Auth"},
		Security:    bearerSecurity,
	}, func(ctx context.Context, input *UpdateMeInput) (*UpdateMeOutput, error) {
		uid, err := requireCallerUUID(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.UpdateMe(ctx, uid, input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &UpdateMeOutput{Body: httpx.Response[UpdatedSelfProfileDto]{Data: *res}}, nil
	})
}

func requireCallerUUID(ctx context.Context) (uuid.UUID, error) {
	claims, ok := middleware.ClaimsFromContext(ctx)
	if !ok || claims.UserID == "" {
		return uuid.Nil, httpx.Unauthorized("Invalid or expired access token")
	}
	uid, err := uuid.Parse(claims.UserID)
	if err != nil {
		return uuid.Nil, httpx.Unauthorized("Malformed user ID in access token")
	}
	return uid, nil
}
