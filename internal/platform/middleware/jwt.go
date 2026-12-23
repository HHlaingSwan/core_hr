package middleware

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

const (
	AccessTokenTTLSeconds = 3600
	AccessTokenTTL        = time.Hour
	RefreshTokenTTL       = 14 * 24 * time.Hour
)

type ctxKeyClaims struct{}

// UserClaims mirrors the JWT payload contract shared across Web and Mobile clients.
type UserClaims struct {
	UserID     string `json:"userId"`
	Email      string `json:"email"`
	Role       string `json:"role"`
	Name       string `json:"name"`
	OrgID      string `json:"orgId,omitempty"`
	BranchID   string `json:"branchId,omitempty"`
	IsOrgAdmin bool   `json:"isOrgAdmin,omitempty"`
	jwt.RegisteredClaims
}

func WithClaims(ctx context.Context, claims *UserClaims) context.Context {
	return context.WithValue(ctx, ctxKeyClaims{}, claims)
}

func ClaimsFromContext(ctx context.Context) (*UserClaims, bool) {
	c, ok := ctx.Value(ctxKeyClaims{}).(*UserClaims)
	return c, ok && c != nil
}

// TokenSigner signs and verifies HS256 JWT access & refresh tokens with strict algorithm pinning.
type TokenSigner struct {
	accessSecret  []byte
	refreshSecret []byte
}

func NewTokenSigner(accessSecret, refreshSecret string) *TokenSigner {
	if refreshSecret == "" {
		refreshSecret = accessSecret
	}
	return &TokenSigner{
		accessSecret:  []byte(accessSecret),
		refreshSecret: []byte(refreshSecret),
	}
}

func (s *TokenSigner) SignPair(base UserClaims) (accessToken, refreshToken string, refreshExpiresAt time.Time, err error) {
	now := time.Now()
	accessClaims := base
	accessClaims.RegisteredClaims = jwt.RegisteredClaims{
		IssuedAt:  jwt.NewNumericDate(now),
		ExpiresAt: jwt.NewNumericDate(now.Add(AccessTokenTTL)),
	}

	at := jwt.NewWithClaims(jwt.SigningMethodHS256, accessClaims)
	accessStr, err := at.SignedString(s.accessSecret)
	if err != nil {
		return "", "", time.Time{}, fmt.Errorf("signing access token: %w", err)
	}

	refreshExpiresAt = now.Add(RefreshTokenTTL)
	refreshClaims := base
	refreshClaims.RegisteredClaims = jwt.RegisteredClaims{
		ID:        uuid.NewString(),
		IssuedAt:  jwt.NewNumericDate(now),
		ExpiresAt: jwt.NewNumericDate(refreshExpiresAt),
	}

	rt := jwt.NewWithClaims(jwt.SigningMethodHS256, refreshClaims)
	refreshStr, err := rt.SignedString(s.refreshSecret)
	if err != nil {
		return "", "", time.Time{}, fmt.Errorf("signing refresh token: %w", err)
	}

	return accessStr, refreshStr, refreshExpiresAt, nil
}

func (s *TokenSigner) VerifyAccess(raw string) (*UserClaims, error) {
	return verifyHS256(raw, s.accessSecret)
}

func (s *TokenSigner) VerifyRefresh(raw string) (*UserClaims, error) {
	claims, err := verifyHS256(raw, s.refreshSecret)
	if err == nil {
		return claims, nil
	}
	// Seamless compatibility for tokens minted by v1.0.0 Fastify (which signed both tokens with JWT_SECRET)
	if string(s.refreshSecret) != string(s.accessSecret) {
		return verifyHS256(raw, s.accessSecret)
	}
	return nil, err
}

func verifyHS256(raw string, secret []byte) (*UserClaims, error) {
	var claims UserClaims
	token, err := jwt.ParseWithClaims(
		raw,
		&claims,
		func(_ *jwt.Token) (any, error) {
			return secret, nil
		},
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}),
	)
	if err != nil || !token.Valid {
		return nil, fmt.Errorf("invalid token: %w", err)
	}
	return &claims, nil
}

// HashRefreshToken computes a hex-encoded SHA-256 digest so raw refresh tokens are never stored at rest.
func HashRefreshToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}
