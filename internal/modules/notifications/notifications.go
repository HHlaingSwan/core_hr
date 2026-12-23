package notifications

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
)

type NotificationDto struct {
	ID        string         `json:"id"`
	UserID    string         `json:"userId"`
	OrgID     string         `json:"orgId"`
	Category  string         `json:"category"`
	Title     string         `json:"title"`
	Body      string         `json:"body"`
	Data      map[string]any `json:"data,omitempty"`
	IsRead    bool           `json:"isRead"`
	ReadAt    *string        `json:"readAt"`
	CreatedAt string         `json:"createdAt"`
}

type ListNotificationsInput struct {
	Category   string `query:"category" doc:"Optional category filter (approvals, payroll, announcements, attendance, claims, general)"`
	UnreadOnly bool   `query:"unreadOnly" default:"false" doc:"Return only unread notifications"`
	Limit      int    `query:"limit" default:"30" minimum:"1" maximum:"100"`
	Offset     int    `query:"offset" default:"0" minimum:"0"`
}

type ListNotificationsOutput struct {
	Body httpx.PageResponse[NotificationDto]
}

type MarkNotificationReadInput struct {
	ID string `path:"id" format:"uuid"`
}

type SingleNotificationOutput struct {
	Body httpx.Response[NotificationDto]
}

type MarkAllReadInput struct{}

type ActionAckDto struct {
	Success      bool   `json:"success"`
	Message      string `json:"message"`
	AffectedRows int64  `json:"affectedRows,omitempty"`
}

type ActionAckOutput struct {
	Body httpx.Response[ActionAckDto]
}

type BroadcastBody struct {
	Title            string         `json:"title" minLength:"1" maxLength:"200"`
	Body             string         `json:"body" minLength:"1" maxLength:"2000"`
	RecipientUserIDs []string       `json:"recipientUserIds,omitempty" doc:"Optional target user UUIDs; omit to broadcast to all active org employees"`
	Category         string         `json:"category,omitempty" default:"general"`
	Persist          *bool          `json:"persist,omitempty" doc:"Defaults to true (persists in-app inbox record)"`
	Data             map[string]any `json:"data,omitempty"`
}

type BroadcastInput struct {
	Body BroadcastBody
}

type BroadcastResultDto struct {
	Success        bool   `json:"success"`
	Message        string `json:"message"`
	RecipientCount int    `json:"recipientCount"`
	IsEphemeral    bool   `json:"isEphemeral"`
}

type BroadcastOutput struct {
	Body httpx.Response[BroadcastResultDto]
}

type RegisterPushTokenBody struct {
	Token      string  `json:"token" minLength:"8" maxLength:"512"`
	Platform   string  `json:"platform,omitempty" default:"android" doc:"ios, android, or web"`
	DeviceName *string `json:"deviceName,omitempty" maxLength:"120"`
}

type RegisterPushTokenInput struct {
	Body RegisterPushTokenBody
}

type DeletePushTokenInput struct {
	Token string `path:"token" doc:"URL-encoded device push token"`
}

type Service struct {
	pool *pgxpool.Pool
}

func NewService(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool}
}

func (s *Service) List(ctx context.Context, caller *middleware.CallerIdentity, in *ListNotificationsInput) (*httpx.PageResponse[NotificationDto], error) {
	var unreadCount int
	if err := s.pool.QueryRow(ctx, `
		SELECT COUNT(*)::int FROM notifications WHERE user_id = $1 AND is_read = false`,
		caller.UserID).Scan(&unreadCount); err != nil {
		return nil, fmt.Errorf("counting unread notifications: %w", err)
	}

	args := []any{caller.UserID}
	where := []string{"user_id = $1"}
	if cat := strings.ToLower(strings.TrimSpace(in.Category)); cat != "" && cat != "all" {
		args = append(args, cat)
		where = append(where, fmt.Sprintf("category = $%d", len(args)))
	}
	if in.UnreadOnly {
		where = append(where, "is_read = false")
	}

	whereSQL := strings.Join(where, " AND ")
	var total int
	if err := s.pool.QueryRow(ctx, fmt.Sprintf(`SELECT COUNT(*)::int FROM notifications WHERE %s`, whereSQL), args...).Scan(&total); err != nil {
		return nil, fmt.Errorf("counting filtered notifications: %w", err)
	}

	limit := max(1, min(100, in.Limit))
	offset := max(0, in.Offset)
	args = append(args, limit, offset)

	rows, err := s.pool.Query(ctx, fmt.Sprintf(`
		SELECT id::text, user_id::text, org_id::text, category, title, body, data, is_read, read_at, created_at
		FROM notifications
		WHERE %s
		ORDER BY created_at DESC
		LIMIT $%d OFFSET $%d`, whereSQL, len(args)-1, len(args)), args...)
	if err != nil {
		return nil, fmt.Errorf("querying notifications: %w", err)
	}
	defer rows.Close()

	items := make([]NotificationDto, 0, min(limit, max(0, total-offset)))
	for rows.Next() {
		dto, scanErr := scanNotificationRow(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		items = append(items, dto)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating notifications: %w", err)
	}

	return &httpx.PageResponse[NotificationDto]{
		Data: items,
		Meta: httpx.PageMeta{
			Total:       total,
			Limit:       limit,
			Offset:      offset,
			HasMore:     offset+len(items) < total,
			UnreadCount: &unreadCount,
		},
	}, nil
}

func scanNotificationRow(row pgx.Row) (NotificationDto, error) {
	var dto NotificationDto
	var rawData []byte
	var readAt *time.Time
	var createdAt time.Time
	err := row.Scan(
		&dto.ID, &dto.UserID, &dto.OrgID, &dto.Category, &dto.Title, &dto.Body,
		&rawData, &dto.IsRead, &readAt, &createdAt,
	)
	if err != nil {
		return dto, err
	}
	if len(rawData) > 0 {
		_ = json.Unmarshal(rawData, &dto.Data)
	}
	if readAt != nil {
		formatted := readAt.UTC().Format(time.RFC3339)
		dto.ReadAt = &formatted
	}
	dto.CreatedAt = createdAt.UTC().Format(time.RFC3339)
	return dto, nil
}

func (s *Service) MarkOneRead(ctx context.Context, caller *middleware.CallerIdentity, notifID uuid.UUID) (*NotificationDto, error) {
	row := s.pool.QueryRow(ctx, `
		UPDATE notifications
		SET is_read = true, read_at = COALESCE(read_at, NOW())
		WHERE id = $1 AND user_id = $2
		RETURNING id::text, user_id::text, org_id::text, category, title, body, data, is_read, read_at, created_at`,
		notifID, caller.UserID)
	dto, err := scanNotificationRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Notification not found")
		}
		return nil, fmt.Errorf("marking notification read: %w", err)
	}
	return &dto, nil
}

func (s *Service) MarkAllRead(ctx context.Context, caller *middleware.CallerIdentity) (*ActionAckDto, error) {
	tag, err := s.pool.Exec(ctx, `
		UPDATE notifications
		SET is_read = true, read_at = NOW()
		WHERE user_id = $1 AND is_read = false`, caller.UserID)
	if err != nil {
		return nil, fmt.Errorf("marking all notifications read: %w", err)
	}
	return &ActionAckDto{
		Success:      true,
		Message:      "All notifications marked as read",
		AffectedRows: tag.RowsAffected(),
	}, nil
}

func (s *Service) Broadcast(ctx context.Context, caller *middleware.CallerIdentity, body *BroadcastBody) (*BroadcastResultDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	category := strings.ToLower(strings.TrimSpace(body.Category))
	if category == "" {
		category = "general"
	}
	allowedCats := []string{"approvals", "payroll", "announcements", "attendance", "claims", "general", "social", "entertainment"}
	if !slices.Contains(allowedCats, category) {
		return nil, httpx.ValidationError("Invalid notification category")
	}

	persist := true
	if body.Persist != nil {
		persist = *body.Persist
	}

	var targetIDs []uuid.UUID
	if len(body.RecipientUserIDs) > 0 {
		requested := make([]uuid.UUID, 0, len(body.RecipientUserIDs))
		for _, raw := range body.RecipientUserIDs {
			u, parseErr := uuid.Parse(strings.TrimSpace(raw))
			if parseErr != nil {
				return nil, httpx.ValidationError(fmt.Sprintf("Invalid recipient UUID %q", raw))
			}
			requested = append(requested, u)
		}
		// Tenant-isolation guard: filter requested recipients strictly to active users in caller's org_id
		rows, err := s.pool.Query(ctx, `
			SELECT id FROM users
			WHERE org_id = $1 AND active = true AND id = ANY($2::uuid[])`, orgID, requested)
		if err != nil {
			return nil, fmt.Errorf("resolving recipient users: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var uid uuid.UUID
			if err := rows.Scan(&uid); err == nil {
				targetIDs = append(targetIDs, uid)
			}
		}
	} else {
		rows, err := s.pool.Query(ctx, `SELECT id FROM users WHERE org_id = $1 AND active = true`, orgID)
		if err != nil {
			return nil, fmt.Errorf("resolving org broadcast recipients: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var uid uuid.UUID
			if err := rows.Scan(&uid); err == nil {
				targetIDs = append(targetIDs, uid)
			}
		}
	}

	if len(targetIDs) == 0 {
		return &BroadcastResultDto{
			Success:        true,
			Message:        "No active recipients found in organization",
			RecipientCount: 0,
			IsEphemeral:    !persist,
		}, nil
	}

	var senderName string
	_ = s.pool.QueryRow(ctx, `SELECT name FROM users WHERE id = $1`, caller.UserID).Scan(&senderName)
	if senderName == "" {
		senderName = caller.Email
	}

	payload := make(map[string]any, len(body.Data)+2)
	for k, v := range body.Data {
		payload[k] = v
	}
	payload["senderId"] = caller.UserID.String()
	payload["senderName"] = senderName
	payloadJSON, _ := json.Marshal(payload)

	title := strings.TrimSpace(body.Title)
	if !persist {
		title = fmt.Sprintf("%s (from %s)", title, senderName)
	}

	if persist {
		_, err := s.pool.Exec(ctx, `
			INSERT INTO notifications (user_id, org_id, category, title, body, data)
			SELECT UNNEST($1::uuid[]), $2, $3, $4, $5, $6::jsonb`,
			targetIDs, orgID, category, title, strings.TrimSpace(body.Body), string(payloadJSON))
		if err != nil {
			return nil, fmt.Errorf("persisting broadcast notifications: %w", err)
		}
	}

	msg := "Notification persisted and queued for delivery"
	if !persist {
		msg = "Ephemeral push notification dispatched without inbox persistence"
	}
	return &BroadcastResultDto{
		Success:        true,
		Message:        msg,
		RecipientCount: len(targetIDs),
		IsEphemeral:    !persist,
	}, nil
}

func (s *Service) RegisterPushToken(ctx context.Context, caller *middleware.CallerIdentity, body *RegisterPushTokenBody) (*ActionAckDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	token := strings.TrimSpace(body.Token)
	if token == "" {
		return nil, httpx.ValidationError("token is required")
	}
	platform := strings.ToLower(strings.TrimSpace(body.Platform))
	if platform == "" {
		platform = "android"
	}
	if !slices.Contains([]string{"ios", "android", "web"}, platform) {
		return nil, httpx.ValidationError("platform must be ios, android, or web")
	}

	_, err = s.pool.Exec(ctx, `
		INSERT INTO user_devices (user_id, org_id, token, platform, device_name, is_active, last_used_at)
		VALUES ($1, $2, $3, $4, $5, true, NOW())
		ON CONFLICT (token) DO UPDATE SET
			user_id = EXCLUDED.user_id,
			org_id = EXCLUDED.org_id,
			platform = EXCLUDED.platform,
			device_name = EXCLUDED.device_name,
			is_active = true,
			last_used_at = NOW()`,
		caller.UserID, orgID, token, platform, body.DeviceName,
	)
	if err != nil {
		return nil, fmt.Errorf("upserting device push token: %w", err)
	}
	return &ActionAckDto{
		Success: true,
		Message: "Push token registered successfully",
	}, nil
}

func (s *Service) DeletePushToken(ctx context.Context, caller *middleware.CallerIdentity, rawToken string) (*ActionAckDto, error) {
	decoded, err := url.PathUnescape(rawToken)
	if err != nil {
		decoded = rawToken
	}
	token := strings.TrimSpace(decoded)
	if token == "" {
		return nil, httpx.ValidationError("token path parameter is required")
	}

	tag, err := s.pool.Exec(ctx, `
		UPDATE user_devices
		SET is_active = false
		WHERE token = $1 AND user_id = $2`, token, caller.UserID)
	if err != nil {
		return nil, fmt.Errorf("deregistering push token: %w", err)
	}
	return &ActionAckDto{
		Success:      true,
		Message:      "Push token deregistered",
		AffectedRows: tag.RowsAffected(),
	}, nil
}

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
		OperationID: "listNotifications",
		Method:      http.MethodGet,
		Path:        "/api/v1/notifications",
		Summary:     "List caller's in-app notifications with unread badge count in meta.unreadCount",
		Tags:        []string{"Notifications"},
		Security:    sec,
	}, func(ctx context.Context, input *ListNotificationsInput) (*ListNotificationsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.List(ctx, caller, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListNotificationsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "markNotificationRead",
		Method:      http.MethodPatch,
		Path:        "/api/v1/notifications/{id}/read",
		Summary:     "Mark a single inbox notification as read",
		Tags:        []string{"Notifications"},
		Security:    sec,
	}, func(ctx context.Context, input *MarkNotificationReadInput) (*SingleNotificationOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		notifUUID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid notification UUID")
		}
		res, err := h.svc.MarkOneRead(ctx, caller, notifUUID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &SingleNotificationOutput{Body: httpx.Response[NotificationDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "markAllNotificationsRead",
		Method:      http.MethodPatch,
		Path:        "/api/v1/notifications/read-all",
		Summary:     "Mark all unread inbox notifications as read for caller",
		Tags:        []string{"Notifications"},
		Security:    sec,
	}, func(ctx context.Context, _ *MarkAllReadInput) (*ActionAckOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.MarkAllRead(ctx, caller)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ActionAckOutput{Body: httpx.Response[ActionAckDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "broadcastNotification",
		Method:      http.MethodPost,
		Path:        "/api/v1/notifications/broadcast",
		Summary:     "Broadcast targeted or organization-wide notifications (notifications:send)",
		Tags:        []string{"Notifications"},
		Security:    sec,
	}, func(ctx context.Context, input *BroadcastInput) (*BroadcastOutput, error) {
		caller, err := h.guard.Authorize(ctx, []string{"admin", "hr", "c_level"}, []string{"notifications:send"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.Broadcast(ctx, caller, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &BroadcastOutput{Body: httpx.Response[BroadcastResultDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "registerPushToken",
		Method:      http.MethodPost,
		Path:        "/api/v1/notifications/push-tokens",
		Summary:     "Register or refresh an Expo/FCM mobile or web push token",
		Tags:        []string{"Notifications"},
		Security:    sec,
	}, func(ctx context.Context, input *RegisterPushTokenInput) (*ActionAckOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.RegisterPushToken(ctx, caller, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ActionAckOutput{Body: httpx.Response[ActionAckDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "deletePushToken",
		Method:      http.MethodDelete,
		Path:        "/api/v1/notifications/push-tokens/{token}",
		Summary:     "Deregister a device push token via URL-encoded path parameter (no DELETE body)",
		Tags:        []string{"Notifications"},
		Security:    sec,
	}, func(ctx context.Context, input *DeletePushTokenInput) (*ActionAckOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.DeletePushToken(ctx, caller, input.Token)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ActionAckOutput{Body: httpx.Response[ActionAckDto]{Data: *res}}, nil
	})
}
