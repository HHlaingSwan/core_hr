package middleware

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sync/singleflight"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/platform/cache"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

const permsCacheTTL = 5 * time.Minute

type ctxKeyEffectivePerms struct{}

type EffectivePermissions struct {
	Role              string   `json:"role"`
	RoleID            *string  `json:"roleId,omitempty"`
	RoleIDs           []string `json:"roleIds"`
	IsCustomRole      bool     `json:"isCustomRole"`
	IsOrgAdmin        bool     `json:"isOrgAdmin"`
	Active            bool     `json:"active"`
	HasExplicitPolicy bool     `json:"hasExplicitPolicy"`
	Permissions       []string `json:"permissions"`
}

func WithEffectivePermissions(ctx context.Context, perms *EffectivePermissions) context.Context {
	return context.WithValue(ctx, ctxKeyEffectivePerms{}, perms)
}

func EffectivePermissionsFromContext(ctx context.Context) (*EffectivePermissions, bool) {
	p, ok := ctx.Value(ctxKeyEffectivePerms{}).(*EffectivePermissions)
	return p, ok && p != nil
}

// Guard coordinates JWT authentication and cached PBAC permission evaluation.
type Guard struct {
	signer  *TokenSigner
	queries *sqlc.Queries
	cache   *cache.Store
	logger  *slog.Logger
	sf      singleflight.Group
}

func NewGuard(signer *TokenSigner, queries *sqlc.Queries, cacheStore *cache.Store, logger *slog.Logger) *Guard {
	return &Guard{
		signer:  signer,
		queries: queries,
		cache:   cacheStore,
		logger:  logger,
	}
}

func permsCacheKey(userID string) string {
	return "omni:auth:perms:" + userID
}

func (g *Guard) InvalidateUserPermissions(ctx context.Context, userID string) {
	if g.cache == nil {
		return
	}
	if userID != "" {
		g.cache.Delete(ctx, permsCacheKey(userID))
	} else {
		g.cache.InvalidatePrefix(ctx, "omni:auth:perms:")
	}
}

// ResolveEffectivePermissions loads a user's merged RBAC permissions with per-request,
// L1/Redis, and singleflight stampede protection.
func (g *Guard) ResolveEffectivePermissions(ctx context.Context, userID uuid.UUID) (*EffectivePermissions, error) {
	if existing, ok := EffectivePermissionsFromContext(ctx); ok {
		return existing, nil
	}

	uidStr := userID.String()
	cacheKey := permsCacheKey(uidStr)
	if g.cache != nil {
		var cached EffectivePermissions
		if g.cache.GetJSON(ctx, cacheKey, &cached) {
			return &cached, nil
		}
	}

	val, err, _ := g.sf.Do(uidStr, func() (any, error) {
		row, err := g.queries.GetUserEffectivePermissions(ctx, userID)
		if err != nil {
			return nil, fmt.Errorf("loading effective permissions for user %s: %w", uidStr, err)
		}

		roleIDs := slices.Clone(row.RoleIds)
		if roleIDs == nil {
			roleIDs = []string{}
		}
		perms := slices.Clone(row.Permissions)
		if perms == nil {
			perms = []string{}
		}

		var primaryRoleID *string
		if len(roleIDs) > 0 {
			r0 := roleIDs[0]
			primaryRoleID = &r0
		} else if row.RoleID != nil {
			s := row.RoleID.String()
			primaryRoleID = &s
		}

		hasExplicit := row.HasCustomRole || len(roleIDs) > 1 || len(perms) > 0
		res := &EffectivePermissions{
			Role:              row.Role,
			RoleID:            primaryRoleID,
			RoleIDs:           roleIDs,
			IsCustomRole:      row.HasCustomRole,
			IsOrgAdmin:        row.IsOrgAdmin || strings.EqualFold(row.Role, "org_admin"),
			Active:            row.Active,
			HasExplicitPolicy: hasExplicit,
			Permissions:       perms,
		}

		if g.cache != nil {
			_ = g.cache.SetJSON(ctx, cacheKey, res, permsCacheTTL)
		}
		return res, nil
	})
	if err != nil {
		return nil, err
	}

	resolved, _ := val.(*EffectivePermissions)
	return resolved, nil
}

// TryExtractClaims parses an optional Bearer token without rejecting unauthenticated requests.
func (g *Guard) TryExtractClaims(r *http.Request) (*UserClaims, bool) {
	rawHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if !strings.HasPrefix(rawHeader, "Bearer ") && !strings.HasPrefix(rawHeader, "bearer ") {
		return nil, false
	}
	rawToken := strings.TrimSpace(rawHeader[7:])
	if rawToken == "" {
		return nil, false
	}
	claims, err := g.signer.VerifyAccess(rawToken)
	if err != nil {
		return nil, false
	}
	return claims, true
}

// OptionalAuth populates UserClaims on context when a valid Bearer token is present (used before rate limiting & idempotency).
func (g *Guard) OptionalAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if claims, ok := g.TryExtractClaims(r); ok {
			r = r.WithContext(WithClaims(r.Context(), claims))
		}
		next.ServeHTTP(w, r)
	})
}

// Authenticate strictly enforces a valid Bearer access token.
func (g *Guard) Authenticate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := ClaimsFromContext(r.Context()); ok {
			next.ServeHTTP(w, r)
			return
		}
		claims, ok := g.TryExtractClaims(r)
		if !ok {
			httpx.WriteError(r.Context(), w, g.logger, httpx.Unauthorized("Invalid or expired access token"))
			return
		}
		next.ServeHTTP(w, r.WithContext(WithClaims(r.Context(), claims)))
	})
}

func (g *Guard) RequireSuperAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims, ok := ClaimsFromContext(r.Context())
		if !ok {
			httpx.WriteError(r.Context(), w, g.logger, httpx.Unauthorized("Authentication required"))
			return
		}
		if !strings.EqualFold(claims.Role, "superadmin") {
			httpx.WriteError(r.Context(), w, g.logger, httpx.Forbidden("Platform SuperAdmin access required"))
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (g *Guard) RequirePermission(requiredCodes ...string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			claims, ok := ClaimsFromContext(r.Context())
			if !ok {
				httpx.WriteError(r.Context(), w, g.logger, httpx.Unauthorized("Authentication required"))
				return
			}
			if claims.IsOrgAdmin || strings.EqualFold(claims.Role, "org_admin") {
				next.ServeHTTP(w, r)
				return
			}

			uid, err := uuid.Parse(claims.UserID)
			if err != nil {
				httpx.WriteError(r.Context(), w, g.logger, httpx.Unauthorized("Malformed user identity"))
				return
			}

			eff, err := g.ResolveEffectivePermissions(r.Context(), uid)
			if err != nil {
				httpx.WriteError(r.Context(), w, g.logger, err)
				return
			}
			if !eff.Active {
				httpx.WriteError(r.Context(), w, g.logger, httpx.Forbidden("Account is deactivated"))
				return
			}
			if eff.IsOrgAdmin || slices.Contains(eff.Permissions, "*") || hasAny(eff.Permissions, requiredCodes) {
				next.ServeHTTP(w, r.WithContext(WithEffectivePermissions(r.Context(), eff)))
				return
			}

			httpx.WriteError(r.Context(), w, g.logger, httpx.Forbidden(
				fmt.Sprintf("Access denied: requires permission %s", strings.Join(requiredCodes, " or ")),
			))
		})
	}
}

func (g *Guard) RequireRoleOrPermission(allowedRoles []string, requiredCodes []string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			claims, ok := ClaimsFromContext(r.Context())
			if !ok {
				httpx.WriteError(r.Context(), w, g.logger, httpx.Unauthorized("Authentication required"))
				return
			}
			if slices.Contains(allowedRoles, "superadmin") && strings.EqualFold(claims.Role, "superadmin") {
				next.ServeHTTP(w, r)
				return
			}
			if claims.IsOrgAdmin || strings.EqualFold(claims.Role, "org_admin") {
				next.ServeHTTP(w, r)
				return
			}

			uid, err := uuid.Parse(claims.UserID)
			if err != nil {
				httpx.WriteError(r.Context(), w, g.logger, httpx.Unauthorized("Malformed user identity"))
				return
			}

			eff, err := g.ResolveEffectivePermissions(r.Context(), uid)
			if err != nil {
				httpx.WriteError(r.Context(), w, g.logger, err)
				return
			}
			if !eff.Active {
				httpx.WriteError(r.Context(), w, g.logger, httpx.Forbidden("Account is deactivated"))
				return
			}
			if eff.IsOrgAdmin || slices.Contains(eff.Permissions, "*") || hasAny(eff.Permissions, requiredCodes) {
				next.ServeHTTP(w, r.WithContext(WithEffectivePermissions(r.Context(), eff)))
				return
			}
			if !eff.HasExplicitPolicy && matchesBaseRole(eff.Role, allowedRoles) {
				next.ServeHTTP(w, r.WithContext(WithEffectivePermissions(r.Context(), eff)))
				return
			}

			httpx.WriteError(r.Context(), w, g.logger, httpx.Forbidden(
				fmt.Sprintf("Access denied: requires permission %s", strings.Join(requiredCodes, " or ")),
			))
		})
	}
}

func hasAny(haystack, needles []string) bool {
	for _, n := range needles {
		if slices.Contains(haystack, n) {
			return true
		}
	}
	return false
}

func matchesBaseRole(userRole string, allowed []string) bool {
	r := strings.ToLower(strings.TrimSpace(userRole))
	candidates := []string{r}
	if r == "finance" {
		candidates = append(candidates, "payroll")
	} else if r == "payroll" {
		candidates = append(candidates, "finance")
	}
	for _, c := range candidates {
		if slices.Contains(allowed, c) {
			return true
		}
	}
	return false
}
