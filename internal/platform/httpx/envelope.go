package httpx

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type ctxKeyRequestID struct{}
type ctxKeyClientIP struct{}

func WithRequestID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, ctxKeyRequestID{}, id)
}

func RequestIDFromContext(ctx context.Context) string {
	if v, ok := ctx.Value(ctxKeyRequestID{}).(string); ok {
		return v
	}
	return ""
}

func WithClientIP(ctx context.Context, ip string) context.Context {
	return context.WithValue(ctx, ctxKeyClientIP{}, ip)
}

func ClientIPFromContext(ctx context.Context) string {
	if v, ok := ctx.Value(ctxKeyClientIP{}).(string); ok {
		return v
	}
	return ""
}

// Response is the canonical single-resource /api/v1 success envelope.
type Response[T any] struct {
	Data T `json:"data"`
}

// DeletedIDDto is the shared response payload for delete/deactivate endpoints.
type DeletedIDDto struct {
	ID string `json:"id"`
}

// PageMeta carries uniform pagination metadata across all /api/v1 list endpoints.
type PageMeta struct {
	Total       int    `json:"total" doc:"Total matching items"`
	Limit       int    `json:"limit" doc:"Page size limit"`
	Offset      int    `json:"offset" doc:"Zero-based item offset"`
	HasMore     bool   `json:"hasMore" doc:"True when additional items remain"`
	NextCursor  string `json:"nextCursor,omitempty" doc:"Optional cursor for next page"`
	UnreadCount *int   `json:"unreadCount,omitempty" doc:"Optional unread badge total"`
}

// PageResponse is the canonical paginated list /api/v1 success envelope.
type PageResponse[T any] struct {
	Data []T      `json:"data"`
	Meta PageMeta `json:"meta"`
}

type FieldError struct {
	Field   string `json:"field" doc:"JSON field path"`
	Message string `json:"message" doc:"Human-readable validation issue"`
	Code    string `json:"code,omitempty" doc:"Machine-readable rule code"`
}

type ApiErrorBody struct {
	Code      string       `json:"code" doc:"Machine-readable error code"`
	Message   string       `json:"message" doc:"Safe user-facing error summary"`
	Details   []FieldError `json:"details,omitempty" doc:"Optional field-level validation issues"`
	RequestID string       `json:"requestId,omitempty" doc:"Correlation request ID"`
}

type ErrorResponse struct {
	Error ApiErrorBody `json:"error"`
}

// AppError represents a domain or transport error that maps deterministically to an HTTP status.
type AppError struct {
	Status  int
	Code    string
	Message string
	Details []FieldError
	Cause   error
}

func (e *AppError) Error() string {
	if e.Cause != nil {
		return e.Message + ": " + e.Cause.Error()
	}
	return e.Message
}

func (e *AppError) Unwrap() error {
	return e.Cause
}

func (e *AppError) GetStatus() int {
	return e.Status
}

// MarshalJSON ensures Huma v2 serializes AppError using the canonical { error: { ... } } envelope
// instead of exposing Go struct fields (Status, Code, Cause).
func (e *AppError) MarshalJSON() ([]byte, error) {
	return json.Marshal(ErrorResponse{
		Error: ApiErrorBody{
			Code:    e.Code,
			Message: e.Message,
			Details: e.Details,
		},
	})
}

func BadRequest(code, message string, details ...FieldError) *AppError {
	if code == "" {
		code = "BAD_REQUEST"
	}
	return &AppError{Status: http.StatusBadRequest, Code: code, Message: message, Details: details}
}

func ValidationError(message string, details ...FieldError) *AppError {
	if message == "" {
		message = "Request validation failed"
	}
	return &AppError{Status: http.StatusBadRequest, Code: "VALIDATION_ERROR", Message: message, Details: details}
}

func Unauthorized(message string) *AppError {
	if message == "" {
		message = "Invalid or expired authentication credentials"
	}
	return &AppError{Status: http.StatusUnauthorized, Code: "UNAUTHORIZED", Message: message}
}

func Forbidden(message string) *AppError {
	if message == "" {
		message = "You do not have permission to access this resource"
	}
	return &AppError{Status: http.StatusForbidden, Code: "FORBIDDEN", Message: message}
}

func NotFound(message string) *AppError {
	if message == "" {
		message = "Requested resource was not found"
	}
	return &AppError{Status: http.StatusNotFound, Code: "NOT_FOUND", Message: message}
}

func Conflict(code, message string) *AppError {
	if code == "" {
		code = "CONFLICT"
	}
	return &AppError{Status: http.StatusConflict, Code: code, Message: message}
}

func TooManyRequests(message string) *AppError {
	if message == "" {
		message = "Too many requests; please retry shortly"
	}
	return &AppError{Status: http.StatusTooManyRequests, Code: "RATE_LIMITED", Message: message}
}

func Internal(cause error) *AppError {
	return &AppError{
		Status:  http.StatusInternalServerError,
		Code:    "INTERNAL_ERROR",
		Message: "An unexpected server error occurred",
		Cause:   cause,
	}
}

// Classify translates database and domain errors into a safe AppError without leaking SQL internals.
func Classify(err error) *AppError {
	if err == nil {
		return nil
	}
	if appErr, ok := errors.AsType[*AppError](err); ok {
		if appErr.Status >= http.StatusInternalServerError {
			slog.Error("api internal error",
				slog.String("code", appErr.Code),
				slog.Any("cause", appErr.Cause),
				slog.String("error", appErr.Error()),
			)
		}
		return appErr
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return NotFound("Requested record was not found")
	}
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok {
		switch pgErr.Code {
		case "23505":
			return Conflict("UNIQUE_CONFLICT", "A record with this unique identifier already exists")
		case "23503":
			return BadRequest("FOREIGN_KEY_VIOLATION", "Referenced parent or related record does not exist")
		case "23502":
			return BadRequest("REQUIRED_FIELD_MISSING", "A required field is missing")
		}
		slog.Error("unhandled postgres error",
			slog.String("pg_code", pgErr.Code),
			slog.String("pg_message", pgErr.Message),
			slog.String("pg_detail", pgErr.Detail),
		)
	} else {
		slog.Error("unhandled api error", slog.Any("err", err))
	}
	return Internal(err)
}

func WriteJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func WriteData[T any](w http.ResponseWriter, status int, data T) {
	WriteJSON(w, status, Response[T]{Data: data})
}

func WriteError(ctx context.Context, w http.ResponseWriter, logger *slog.Logger, err error) {
	appErr := Classify(err)
	reqID := RequestIDFromContext(ctx)

	if appErr.Status >= 500 && logger != nil {
		logger.ErrorContext(ctx, "unhandled server error",
			slog.Int("status", appErr.Status),
			slog.String("code", appErr.Code),
			slog.String("request_id", reqID),
			slog.Any("err", err),
		)
	}

	WriteJSON(w, appErr.Status, ErrorResponse{
		Error: ApiErrorBody{
			Code:      appErr.Code,
			Message:   appErr.Message,
			Details:   appErr.Details,
			RequestID: reqID,
		},
	})
}
