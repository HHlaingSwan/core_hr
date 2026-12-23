package middleware

import (
	"context"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/time/rate"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

type visitorBucket struct {
	limiter  *rate.Limiter
	lastSeen time.Time
}

// RateLimiter enforces per-identity or per-IP token-bucket rate limits
// (50 req/min on strict auth endpoints; 1000 req/min on general endpoints).
type RateLimiter struct {
	mu       sync.Mutex
	visitors map[string]*visitorBucket
}

func NewRateLimiter(ctx context.Context) *RateLimiter {
	rl := &RateLimiter{
		visitors: make(map[string]*visitorBucket, 256),
	}
	go rl.cleanupLoop(ctx)
	return rl
}

func (rl *RateLimiter) cleanupLoop(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Minute)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			cutoff := time.Now().Add(-5 * time.Minute)
			rl.mu.Lock()
			for k, v := range rl.visitors {
				if v.lastSeen.Before(cutoff) {
					delete(rl.visitors, k)
				}
			}
			rl.mu.Unlock()
		}
	}
}

func (rl *RateLimiter) allow(key string, perMinute int) bool {
	now := time.Now()
	limit := rate.Every(time.Minute / time.Duration(max(perMinute, 1)))
	burst := max(perMinute/2, 10)

	rl.mu.Lock()
	v, ok := rl.visitors[key]
	if !ok {
		v = &visitorBucket{
			limiter: rate.NewLimiter(limit, burst),
		}
		rl.visitors[key] = v
	}
	v.lastSeen = now
	rl.mu.Unlock()

	return v.limiter.Allow()
}

func (rl *RateLimiter) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if path == "/health" || r.Method == http.MethodOptions {
			next.ServeHTTP(w, r)
			return
		}

		ip := clientIP(r)
		isStrictAuth := path == "/api/v1/auth/login" || path == "/api/v1/auth/register-org"

		var key string
		perMin := 1000
		if isStrictAuth {
			key = "auth:" + ip
			perMin = 50
		} else if claims, ok := ClaimsFromContext(r.Context()); ok && claims.UserID != "" {
			key = "user:" + claims.UserID
		} else {
			key = "ip:" + ip
		}

		if !rl.allow(key, perMin) {
			httpx.WriteError(r.Context(), w, nil, httpx.TooManyRequests("Rate limit exceeded; please slow down"))
			return
		}

		next.ServeHTTP(w, r)
	})
}

func clientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		first, _, _ := strings.Cut(xff, ",")
		if trimmed := strings.TrimSpace(first); trimmed != "" {
			return trimmed
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}
