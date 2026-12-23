package middleware

import (
	"log/slog"
	"net/http"
	"runtime/debug"
	"time"

	"github.com/google/uuid"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

// RequestIDAndSecurityHeaders attaches a correlation X-Request-Id and standard security headers.
func RequestIDAndSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reqID := r.Header.Get("X-Request-Id")
		if reqID == "" || len(reqID) > 64 {
			reqID = "req_" + uuid.NewString()
		}

		w.Header().Set("X-Request-Id", reqID)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")

		ctx := httpx.WithRequestID(r.Context(), reqID)
		ctx = httpx.WithClientIP(ctx, clientIP(r))
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// Recoverer catches unexpected panics, logs structured stack diagnostics, and returns a safe 500 JSON envelope.
func Recoverer(logger *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if rec := recover(); rec != nil {
					reqID := httpx.RequestIDFromContext(r.Context())
					if logger != nil {
						logger.ErrorContext(r.Context(), "recovered HTTP handler panic",
							slog.String("method", r.Method),
							slog.String("path", r.URL.Path),
							slog.String("request_id", reqID),
							slog.Any("panic", rec),
							slog.String("stack", string(debug.Stack())),
						)
					}
					httpx.WriteJSON(w, http.StatusInternalServerError, httpx.ErrorResponse{
						Error: httpx.ApiErrorBody{
							Code:      "INTERNAL_ERROR",
							Message:   "An unexpected server error occurred",
							RequestID: reqID,
						},
					})
				}
			}()
			next.ServeHTTP(w, r)
		})
	}
}

// RequestLogger logs structured low-cardinality request metrics via slog.
func RequestLogger(logger *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/health" {
				next.ServeHTTP(w, r)
				return
			}

			start := time.Now()
			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(rec, r)

			if logger == nil {
				return
			}

			durationMs := time.Since(start).Milliseconds()
			attrs := []slog.Attr{
				slog.String("method", r.Method),
				slog.String("path", r.URL.Path),
				slog.Int("status", rec.status),
				slog.Int64("duration_ms", durationMs),
				slog.String("request_id", httpx.RequestIDFromContext(r.Context())),
			}

			switch {
			case rec.status >= 500:
				logger.LogAttrs(r.Context(), slog.LevelError, "http request failed", attrs...)
			case rec.status >= 400:
				logger.LogAttrs(r.Context(), slog.LevelWarn, "http client error", attrs...)
			default:
				logger.LogAttrs(r.Context(), slog.LevelInfo, "http request completed", attrs...)
			}
		})
	}
}
