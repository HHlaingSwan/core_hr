package announcements

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/HHlaingSwan/core_hr/internal/platform/cache"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

type AnnouncementDto struct {
	ID             string `json:"id"`
	OrgID          string `json:"orgId"`
	AuthorityGroup string `json:"authorityGroup"`
	AuthorityCode  string `json:"authorityCode"`
	DirectiveNo    string `json:"directiveNo"`
	Title          string `json:"title"`
	Summary        string `json:"summary"`
	FullBody       string `json:"fullBody"`
	Date           string `json:"date"`
	Issuer         string `json:"issuer"`
	Priority       string `json:"priority"`
	Status         string `json:"status"`
	IsRead         bool   `json:"isRead"`
	CreatedAt      string `json:"createdAt"`
}

type ListAnnouncementsInput struct {
	Priority string `query:"priority" doc:"Optional priority filter: Standard or Urgent"`
	Limit    int    `query:"limit" default:"10" minimum:"1" maximum:"50"`
	Offset   int    `query:"offset" default:"0" minimum:"0"`
}

type ListAnnouncementsOutput struct {
	Body httpx.PageResponse[AnnouncementDto]
}

type CreateAnnouncementBody struct {
	AuthorityGroup string `json:"authorityGroup" minLength:"2" maxLength:"100"`
	AuthorityCode  string `json:"authorityCode" minLength:"2" maxLength:"40"`
	DirectiveNo    string `json:"directiveNo" minLength:"2" maxLength:"80"`
	Title          string `json:"title" minLength:"3" maxLength:"250"`
	Summary        string `json:"summary" minLength:"3" maxLength:"500"`
	FullBody       string `json:"fullBody" minLength:"3" maxLength:"20000"`
	Priority       string `json:"priority,omitempty" default:"Standard" doc:"Standard or Urgent"`
}

type CreateAnnouncementInput struct {
	Body CreateAnnouncementBody
}

type SingleAnnouncementOutput struct {
	Body httpx.Response[AnnouncementDto]
}

type MarkAnnouncementReadInput struct {
	ID string `path:"id" format:"uuid"`
}

type MarkReadResultDto struct {
	ID     string `json:"id"`
	IsRead bool   `json:"isRead"`
}

type MarkAnnouncementReadOutput struct {
	Body httpx.Response[MarkReadResultDto]
}

type Service struct {
	pool  *pgxpool.Pool
	cache *cache.Store
	clock *timeutil.Clock
}

func NewService(pool *pgxpool.Pool, cacheStore *cache.Store, clock *timeutil.Clock) *Service {
	return &Service{pool: pool, cache: cacheStore, clock: clock}
}

func (s *Service) List(ctx context.Context, caller *middleware.CallerIdentity, in *ListAnnouncementsInput) (*httpx.PageResponse[AnnouncementDto], error) {
	// Strict tenant isolation: requires authenticated organization context (fixes v1.0.0 unauthenticated cross-tenant leak)
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	args := []any{orgID}
	where := []string{"a.org_id = $1", "a.status = 'Published'"}
	if p := strings.TrimSpace(in.Priority); p != "" && !strings.EqualFold(p, "all") {
		if strings.EqualFold(p, "urgent") {
			p = "Urgent"
		} else if strings.EqualFold(p, "standard") {
			p = "Standard"
		} else {
			return nil, httpx.ValidationError("priority must be Standard or Urgent")
		}
		args = append(args, p)
		where = append(where, fmt.Sprintf("a.priority = $%d", len(args)))
	}

	whereSQL := strings.Join(where, " AND ")
	var total int
	if err := s.pool.QueryRow(ctx, fmt.Sprintf(`SELECT COUNT(*)::int FROM announcements a WHERE %s`, whereSQL), args...).Scan(&total); err != nil {
		return nil, fmt.Errorf("counting announcements: %w", err)
	}

	limit := in.Limit
	if limit <= 0 {
		limit = 10
	}
	limit = min(50, limit)
	offset := max(0, in.Offset)
	args = append(args, caller.UserID, limit, offset)
	userIdx := len(args) - 2
	limitIdx := len(args) - 1
	offsetIdx := len(args)

	rows, err := s.pool.Query(ctx, fmt.Sprintf(`
		SELECT
			a.id::text,
			a.org_id::text,
			a.authority_group,
			a.authority_code,
			a.directive_no,
			a.title,
			a.summary,
			a.full_body,
			a.date,
			a.issuer,
			a.priority,
			a.status,
			(ar.id IS NOT NULL) AS is_read,
			a.created_at
		FROM announcements a
		LEFT JOIN announcement_reads ar
			ON ar.announcement_id = a.id AND ar.user_id = $%d
		WHERE %s
		ORDER BY a.created_at DESC
		LIMIT $%d OFFSET $%d`, userIdx, whereSQL, limitIdx, offsetIdx), args...)
	if err != nil {
		return nil, fmt.Errorf("querying announcements: %w", err)
	}
	defer rows.Close()

	items := make([]AnnouncementDto, 0, min(limit, max(0, total-offset)))
	for rows.Next() {
		var item AnnouncementDto
		var createdAt time.Time
		if err := rows.Scan(
			&item.ID, &item.OrgID, &item.AuthorityGroup, &item.AuthorityCode, &item.DirectiveNo,
			&item.Title, &item.Summary, &item.FullBody, &item.Date, &item.Issuer,
			&item.Priority, &item.Status, &item.IsRead, &createdAt,
		); err != nil {
			return nil, fmt.Errorf("scanning announcement: %w", err)
		}
		item.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating announcements: %w", err)
	}

	return &httpx.PageResponse[AnnouncementDto]{
		Data: items,
		Meta: httpx.PageMeta{
			Total:   total,
			Limit:   limit,
			Offset:  offset,
			HasMore: offset+len(items) < total,
		},
	}, nil
}

func (s *Service) Create(ctx context.Context, caller *middleware.CallerIdentity, body *CreateAnnouncementBody) (*AnnouncementDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	priority := strings.TrimSpace(body.Priority)
	if priority == "" {
		priority = "Standard"
	}
	if !slices.Contains([]string{"Standard", "Urgent"}, priority) {
		return nil, httpx.ValidationError("priority must be Standard or Urgent")
	}

	issuer := strings.TrimSpace(caller.Email)
	if issuer == "" {
		issuer = "HR Authority"
	}
	todayStr := s.clock.TodayISO()

	var created AnnouncementDto
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var createdAt time.Time
		var createdUUID uuid.UUID
		err := tx.QueryRow(ctx, `
			INSERT INTO announcements (
				org_id, authority_group, authority_code, directive_no,
				title, summary, full_body, date, issuer, priority, status
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'Published')
			RETURNING
				id, id::text, org_id::text, authority_group, authority_code, directive_no,
				title, summary, full_body, date, issuer, priority, status, created_at`,
			orgID,
			strings.TrimSpace(body.AuthorityGroup),
			strings.TrimSpace(body.AuthorityCode),
			strings.TrimSpace(body.DirectiveNo),
			strings.TrimSpace(body.Title),
			strings.TrimSpace(body.Summary),
			strings.TrimSpace(body.FullBody),
			todayStr,
			issuer,
			priority,
		).Scan(
			&createdUUID,
			&created.ID, &created.OrgID, &created.AuthorityGroup, &created.AuthorityCode, &created.DirectiveNo,
			&created.Title, &created.Summary, &created.FullBody, &created.Date, &created.Issuer,
			&created.Priority, &created.Status, &createdAt,
		)
		if err != nil {
			return fmt.Errorf("inserting announcement: %w", err)
		}
		created.IsRead = true
		created.CreatedAt = createdAt.UTC().Format(time.RFC3339)

		// Mark read for author automatically
		_, _ = tx.Exec(ctx, `
			INSERT INTO announcement_reads (announcement_id, user_id)
			VALUES ($1, $2)
			ON CONFLICT (user_id, announcement_id) DO NOTHING`,
			createdUUID, caller.UserID,
		)

		// Persist official directive notifications for all active org members in a single SQL statement
		metaJSON, _ := json.Marshal(map[string]any{
			"actionRoute": "/inbox",
			"targetId":    created.ID,
			"priority":    created.Priority,
		})
		_, err = tx.Exec(ctx, `
			INSERT INTO notifications (user_id, org_id, category, title, body, data)
			SELECT u.id, $1, 'announcements', $2, $3, $4::jsonb
			FROM users u
			WHERE u.org_id = $1 AND u.active = true AND u.id <> $5`,
			orgID,
			fmt.Sprintf("New Directive: %s", created.Title),
			created.Summary,
			string(metaJSON),
			caller.UserID,
		)
		if err != nil {
			return fmt.Errorf("fan-out announcement notifications: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	if s.cache != nil {
		s.cache.InvalidatePrefix(ctx, "omni:announcements:")
	}
	return &created, nil
}

func (s *Service) MarkRead(ctx context.Context, caller *middleware.CallerIdentity, announcementID uuid.UUID) (*MarkReadResultDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM announcements WHERE id = $1 AND org_id = $2)`, announcementID, orgID).Scan(&exists); err != nil {
		return nil, fmt.Errorf("verifying announcement tenant ownership: %w", err)
	}
	if !exists {
		return nil, httpx.NotFound("Announcement not found")
	}

	_, err = s.pool.Exec(ctx, `
		INSERT INTO announcement_reads (announcement_id, user_id)
		VALUES ($1, $2)
		ON CONFLICT (user_id, announcement_id) DO NOTHING`,
		announcementID, caller.UserID,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, httpx.NotFound("Announcement not found")
		}
		return nil, fmt.Errorf("marking announcement read: %w", err)
	}

	return &MarkReadResultDto{
		ID:     announcementID.String(),
		IsRead: true,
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
	manageRoles := []string{"admin", "hr", "director", "c_level"}

	huma.Register(api, huma.Operation{
		OperationID: "listAnnouncements",
		Method:      http.MethodGet,
		Path:        "/api/v1/announcements",
		Summary:     "List published organization announcements with caller read status (strictly org-scoped)",
		Tags:        []string{"Announcements"},
		Security:    sec,
	}, func(ctx context.Context, input *ListAnnouncementsInput) (*ListAnnouncementsOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.List(ctx, caller, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListAnnouncementsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "createAnnouncement",
		Method:        http.MethodPost,
		Path:          "/api/v1/announcements",
		Summary:       "Publish a new organizational directive and notify active employees (announcements:manage)",
		Tags:          []string{"Announcements"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *CreateAnnouncementInput) (*SingleAnnouncementOutput, error) {
		caller, err := h.guard.Authorize(ctx, manageRoles, []string{"announcements:manage"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.Create(ctx, caller, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &SingleAnnouncementOutput{Body: httpx.Response[AnnouncementDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "markAnnouncementRead",
		Method:      http.MethodPost,
		Path:        "/api/v1/announcements/{id}/read",
		Summary:     "Idempotently mark an announcement directive as read",
		Tags:        []string{"Announcements"},
		Security:    sec,
	}, func(ctx context.Context, input *MarkAnnouncementReadInput) (*MarkAnnouncementReadOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		annUUID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid announcement UUID")
		}
		res, err := h.svc.MarkRead(ctx, caller, annUUID)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &MarkAnnouncementReadOutput{Body: httpx.Response[MarkReadResultDto]{Data: *res}}, nil
	})
}
