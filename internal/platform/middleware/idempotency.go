package middleware

import (
	"bytes"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/HHlaingSwan/core_hr/internal/db/sqlc"
	"github.com/HHlaingSwan/core_hr/internal/platform/cache"
)

const idempotencyTTL = 24 * time.Hour

type cachedIdempotency struct {
	StatusCode int    `json:"statusCode"`
	Body       string `json:"responseBody"`
}

type bodyCaptureWriter struct {
	http.ResponseWriter
	status int
	buf    bytes.Buffer
}

func (w *bodyCaptureWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *bodyCaptureWriter) Write(b []byte) (int, error) {
	if w.buf.Len()+len(b) <= 512*1024 {
		_, _ = w.buf.Write(b)
	}
	return w.ResponseWriter.Write(b)
}

// Idempotency guarantees at-most-once mutation execution for requests carrying Idempotency-Key.
func Idempotency(cacheStore *cache.Store, queries *sqlc.Queries) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.Method {
			case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
			default:
				next.ServeHTTP(w, r)
				return
			}

			key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
			if key == "" {
				key = strings.TrimSpace(r.Header.Get("X-Idempotency-Key"))
			}
			if key == "" || len(key) > 128 {
				next.ServeHTTP(w, r)
				return
			}

			var userUUID *uuid.UUID
			scope := "anon"
			if claims, ok := ClaimsFromContext(r.Context()); ok && claims.UserID != "" {
				scope = claims.UserID
				if parsed, err := uuid.Parse(claims.UserID); err == nil {
					userUUID = &parsed
				}
			}

			cacheKey := "omni:idempotency:" + scope + ":" + key
			if cacheStore != nil {
				var hit cachedIdempotency
				if cacheStore.GetJSON(r.Context(), cacheKey, &hit) && hit.StatusCode > 0 {
					w.Header().Set("X-Idempotency-Hit", "true")
					w.Header().Set("Content-Type", "application/json; charset=utf-8")
					w.WriteHeader(hit.StatusCode)
					_, _ = w.Write([]byte(hit.Body))
					return
				}
			}

			if queries != nil {
				rec, err := queries.GetActiveIdempotencyRecord(r.Context(), sqlc.GetActiveIdempotencyRecordParams{
					Key:    key,
					UserID: userUUID,
				})
				if err == nil && rec.StatusCode > 0 {
					w.Header().Set("X-Idempotency-Hit", "true")
					w.Header().Set("Content-Type", "application/json; charset=utf-8")
					w.WriteHeader(int(rec.StatusCode))
					_, _ = w.Write([]byte(rec.ResponseBody))
					return
				}
			}

			capturer := &bodyCaptureWriter{
				ResponseWriter: w,
				status:         http.StatusOK,
			}
			next.ServeHTTP(capturer, r)

			if capturer.status >= 500 || capturer.buf.Len() == 0 {
				return
			}

			bodyStr := capturer.buf.String()
			if cacheStore != nil {
				_ = cacheStore.SetJSON(r.Context(), cacheKey, cachedIdempotency{
					StatusCode: capturer.status,
					Body:       bodyStr,
				}, idempotencyTTL)
			}

			if queries != nil {
				_ = queries.SaveIdempotencyRecord(r.Context(), sqlc.SaveIdempotencyRecordParams{
					Key:          key,
					UserID:       userUUID,
					Method:       r.Method,
					Path:         r.URL.RequestURI(),
					StatusCode:   int32(capturer.status),
					ResponseBody: bodyStr,
					ExpiresAt:    time.Now().Add(idempotencyTTL),
				})
			}
		})
	}
}
