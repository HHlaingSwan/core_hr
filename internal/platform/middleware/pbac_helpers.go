package middleware

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

// CallerIdentity carries parsed UUIDs and effective permissions for authenticated /api/v1 handlers.
type CallerIdentity struct {
	UserID     uuid.UUID
	OrgID      *uuid.UUID
	Email      string
	Role       string
	IsOrgAdmin bool
	Effective  *EffectivePermissions
}

func (c *CallerIdentity) RequireOrgID() (uuid.UUID, error) {
	if c == nil || c.OrgID == nil || *c.OrgID == uuid.Nil {
		return uuid.Nil, httpx.Forbidden("Organization context is required for this endpoint")
	}
	return *c.OrgID, nil
}

func (c *CallerIdentity) HasPermission(codes ...string) bool {
	if c == nil {
		return false
	}
	if c.IsOrgAdmin || (c.Effective != nil && (c.Effective.IsOrgAdmin || slices.Contains(c.Effective.Permissions, "*"))) {
		return true
	}
	if c.Effective == nil {
		return false
	}
	return hasAny(c.Effective.Permissions, codes)
}

// RequireAuthenticated resolves and verifies the caller's JWT identity and effective RBAC permissions.
func (g *Guard) RequireAuthenticated(ctx context.Context) (*CallerIdentity, error) {
	claims, ok := ClaimsFromContext(ctx)
	if !ok || claims.UserID == "" {
		return nil, httpx.Unauthorized("Invalid or expired access token")
	}

	uid, err := uuid.Parse(claims.UserID)
	if err != nil {
		return nil, httpx.Unauthorized("Malformed user identity in token")
	}

	var orgUUID *uuid.UUID
	if claims.OrgID != "" {
		if parsedOrg, parseErr := uuid.Parse(claims.OrgID); parseErr == nil {
			orgUUID = &parsedOrg
		}
	}

	if strings.EqualFold(claims.Role, "superadmin") {
		return &CallerIdentity{
			UserID:     uid,
			OrgID:      orgUUID,
			Email:      claims.Email,
			Role:       "superadmin",
			IsOrgAdmin: false,
			Effective: &EffectivePermissions{
				Role:        "superadmin",
				Active:      true,
				Permissions: []string{"*"},
			},
		}, nil
	}

	eff, err := g.ResolveEffectivePermissions(ctx, uid)
	if err != nil {
		return nil, err
	}
	if !eff.Active {
		return nil, httpx.Forbidden("Account is deactivated")
	}

	return &CallerIdentity{
		UserID:     uid,
		OrgID:      orgUUID,
		Email:      claims.Email,
		Role:       eff.Role,
		IsOrgAdmin: claims.IsOrgAdmin || eff.IsOrgAdmin,
		Effective:  eff,
	}, nil
}

// Authorize verifies that the caller satisfies either the required permission codes or (for unmigrated accounts) allowed base roles.
func (g *Guard) Authorize(ctx context.Context, allowedRoles []string, requiredCodes []string) (*CallerIdentity, error) {
	caller, err := g.RequireAuthenticated(ctx)
	if err != nil {
		return nil, err
	}

	if slices.Contains(allowedRoles, "superadmin") {
		if strings.EqualFold(caller.Role, "superadmin") {
			return caller, nil
		}
		if len(allowedRoles) == 1 && len(requiredCodes) == 0 {
			return nil, httpx.Forbidden("Platform SuperAdmin access required")
		}
	}

	if caller.IsOrgAdmin {
		return caller, nil
	}

	if caller.HasPermission(requiredCodes...) {
		return caller, nil
	}

	if caller.Effective != nil && !caller.Effective.HasExplicitPolicy && matchesBaseRole(caller.Role, allowedRoles) {
		return caller, nil
	}

	if len(requiredCodes) > 0 {
		return nil, httpx.Forbidden(fmt.Sprintf("Access denied: requires '%s' permission", strings.Join(requiredCodes, "' or '")))
	}
	return nil, httpx.Forbidden("You do not have permission to access this resource")
}
