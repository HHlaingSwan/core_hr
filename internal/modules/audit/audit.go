package audit

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

type AuditLogEntryDto struct {
	ID           string         `json:"id"`
	Domain       string         `json:"domain" doc:"leave, attendance, activity, ui, or platform"`
	OrgID        *string        `json:"orgId,omitempty"`
	ActorID      *string        `json:"actorId,omitempty"`
	ActorName    *string        `json:"actorName,omitempty"`
	ActorEmail   *string        `json:"actorEmail,omitempty"`
	ActorRole    *string        `json:"actorRole,omitempty"`
	Action       string         `json:"action"`
	Severity     string         `json:"severity"`
	Module       string         `json:"module"`
	ResourceType *string        `json:"resourceType,omitempty"`
	ResourceID   *string        `json:"resourceId,omitempty"`
	FromStatus   *string        `json:"fromStatus,omitempty"`
	ToStatus     *string        `json:"toStatus,omitempty"`
	Summary      string         `json:"summary"`
	IPAddress    *string        `json:"ipAddress,omitempty"`
	Metadata     map[string]any `json:"metadata,omitempty"`
	CreatedAt    string         `json:"createdAt"`
}

type ListAuditLogsInput struct {
	Domain string `query:"domain" default:"all" doc:"Filter stream: all, leave, attendance, activity, ui, security"`
	Date   string `query:"date" doc:"Optional YYYY-MM-DD date filter"`
	OrgID  string `query:"orgId" doc:"Optional tenant UUID filter (superadmin only)"`
	Search string `query:"search" doc:"Optional search across action, actor, or summary"`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
	Offset int    `query:"offset" default:"0" minimum:"0"`
}

type ListAuditLogsOutput struct {
	Body httpx.PageResponse[AuditLogEntryDto]
}

type UIClickEventInput struct {
	Action       string         `json:"action" minLength:"1" maxLength:"200"`
	ButtonLabel  *string        `json:"buttonLabel,omitempty" maxLength:"200"`
	PagePath     *string        `json:"pagePath,omitempty" maxLength:"300"`
	Module       *string        `json:"module,omitempty" maxLength:"80"`
	ResourceType *string        `json:"resourceType,omitempty" maxLength:"100"`
	ResourceID   *string        `json:"resourceId,omitempty" maxLength:"120"`
	Sensitivity  *string        `json:"sensitivity,omitempty" doc:"sensitive or standard"`
	Metadata     map[string]any `json:"metadata,omitempty"`
	OccurredAt   *string        `json:"occurredAt,omitempty" doc:"Optional RFC3339 timestamp"`
}

type IngestUIClicksBody struct {
	Events []UIClickEventInput `json:"events" minItems:"1" maxItems:"50"`
}

type IngestUIClicksInput struct {
	UserAgent string `header:"User-Agent"`
	Body      IngestUIClicksBody
}

type IngestUIClicksResultDto struct {
	Recorded int `json:"recorded"`
}

type IngestUIClicksOutput struct {
	Body httpx.Response[IngestUIClicksResultDto]
}

var sensitiveKeywords = []string{
	"delete", "remove", "reset", "override", "suspend", "reactivate",
	"approve", "reject", "reimburse", "disburse", "payroll", "salary",
	"compensation", "permission", "role", "access", "export", "bulk",
	"password", "revoke", "tenant", "plan",
}

func classifySensitivity(action, module string, buttonLabel, pagePath, resourceType *string) string {
	var b strings.Builder
	b.WriteString(strings.ToLower(action))
	b.WriteByte(' ')
	b.WriteString(strings.ToLower(module))
	if buttonLabel != nil {
		b.WriteByte(' ')
		b.WriteString(strings.ToLower(*buttonLabel))
	}
	if pagePath != nil {
		b.WriteByte(' ')
		b.WriteString(strings.ToLower(*pagePath))
	}
	if resourceType != nil {
		b.WriteByte(' ')
		b.WriteString(strings.ToLower(*resourceType))
	}
	combined := b.String()
	for _, kw := range sensitiveKeywords {
		if strings.Contains(combined, kw) {
			return "sensitive"
		}
	}
	return "standard"
}

type Service struct {
	pool  *pgxpool.Pool
	clock *timeutil.Clock
}

func NewService(pool *pgxpool.Pool, clock *timeutil.Clock) *Service {
	return &Service{pool: pool, clock: clock}
}

func (s *Service) ListUnified(ctx context.Context, caller *middleware.CallerIdentity, in *ListAuditLogsInput) (*httpx.PageResponse[AuditLogEntryDto], error) {
	isSuperAdmin := strings.EqualFold(caller.Role, "superadmin")
	var orgFilter *uuid.UUID
	if isSuperAdmin {
		if rawOrg := strings.TrimSpace(in.OrgID); rawOrg != "" {
			parsed, err := uuid.Parse(rawOrg)
			if err != nil {
				return nil, httpx.ValidationError("Invalid orgId UUID")
			}
			orgFilter = &parsed
		}
	} else {
		orgID, err := caller.RequireOrgID()
		if err != nil {
			return nil, err
		}
		if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin {
			return nil, httpx.Forbidden("Standard Employee accounts cannot inspect audit logs")
		}
		orgFilter = &orgID
	}

	domain := strings.ToLower(strings.TrimSpace(in.Domain))
	if domain == "" {
		domain = "all"
	}
	if !slices.Contains([]string{"all", "leave", "attendance", "activity", "ui", "security"}, domain) {
		return nil, httpx.ValidationError("domain must be all, leave, attendance, activity, ui, or security")
	}

	var dateStart, dateEnd *time.Time
	if rawDate := strings.TrimSpace(in.Date); rawDate != "" {
		parsedDate, err := timeutil.ParseISODate(rawDate)
		if err != nil {
			return nil, httpx.ValidationError("date must be YYYY-MM-DD")
		}
		startLocal := time.Date(parsedDate.Year(), parsedDate.Month(), parsedDate.Day(), 0, 0, 0, 0, s.clock.Location())
		endLocal := startLocal.AddDate(0, 0, 1)
		dateStart = &startLocal
		dateEnd = &endLocal
	}

	search := strings.ToLower(strings.TrimSpace(in.Search))
	limit := max(1, min(200, in.Limit))
	offset := max(0, in.Offset)

	// Unified UNION ALL across leave_audit_logs, attendance_audit_logs, and activity_logs
	baseCTE := `
		WITH unified AS (
			SELECT
				l.id::text AS id,
				'leave'::text AS domain,
				l.org_id,
				l.actor_id::text AS actor_id,
				u.name AS actor_name,
				u.email AS actor_email,
				u.role AS actor_role,
				l.action,
				'info'::text AS severity,
				'leaves'::text AS module,
				'leave_request'::text AS resource_type,
				l.request_id::text AS resource_id,
				l.from_status,
				l.to_status,
				COALESCE(NULLIF(l.comment, ''), CONCAT('Leave ', COALESCE(lr.code, ''), ' ', l.action)) AS summary,
				NULL::text AS ip_address,
				NULL::text AS raw_meta,
				l.created_at::timestamptz AS created_at
			FROM leave_audit_logs l
			LEFT JOIN users u ON u.id = l.actor_id
			LEFT JOIN leave_requests lr ON lr.id = l.request_id

			UNION ALL

			SELECT
				a.id::text AS id,
				'attendance'::text AS domain,
				a.org_id,
				a.actor_id::text AS actor_id,
				u.name AS actor_name,
				u.email AS actor_email,
				u.role AS actor_role,
				a.action,
				COALESCE(a.severity, 'info') AS severity,
				'attendance'::text AS module,
				'attendance_record'::text AS resource_type,
				a.target_user_id::text AS resource_id,
				NULL::text AS from_status,
				NULL::text AS to_status,
				COALESCE(NULLIF(a.comment, ''), CONCAT('Attendance ', a.action, COALESCE(' for ' || tu.name, ''))) AS summary,
				NULL::text AS ip_address,
				a.metadata AS raw_meta,
				a.created_at::timestamptz AS created_at
			FROM attendance_audit_logs a
			LEFT JOIN users u ON u.id = a.actor_id
			LEFT JOIN users tu ON tu.id = a.target_user_id

			UNION ALL

			SELECT
				ac.id::text AS id,
				CASE WHEN ac.source = 'ui_click' THEN 'ui' ELSE 'activity' END AS domain,
				ac.org_id,
				ac.actor_id::text AS actor_id,
				u.name AS actor_name,
				COALESCE(ac.actor_email, u.email) AS actor_email,
				COALESCE(ac.actor_role, u.role) AS actor_role,
				ac.action,
				ac.sensitivity AS severity,
				COALESCE(ac.module, 'system') AS module,
				ac.resource_type,
				ac.resource_id,
				NULL::text AS from_status,
				NULL::text AS to_status,
				COALESCE(NULLIF(ac.button_label, ''), ac.action) AS summary,
				ac.ip_address,
				ac.metadata::text AS raw_meta,
				ac.created_at AS created_at
			FROM activity_logs ac
			LEFT JOIN users u ON u.id = ac.actor_id
		)`

	args := make([]any, 0, 6)
	where := []string{"1 = 1"}
	if orgFilter != nil {
		args = append(args, *orgFilter)
		where = append(where, fmt.Sprintf("org_id = $%d", len(args)))
	}
	switch domain {
	case "leave", "attendance", "ui":
		args = append(args, domain)
		where = append(where, fmt.Sprintf("domain = $%d", len(args)))
	case "activity":
		where = append(where, "domain IN ('activity', 'ui')")
	case "security":
		where = append(where, "(severity IN ('sensitive', 'warning', 'critical') OR module IN ('roles', 'auth', 'platform'))")
	}
	if dateStart != nil && dateEnd != nil {
		args = append(args, *dateStart, *dateEnd)
		where = append(where, fmt.Sprintf("created_at >= $%d AND created_at < $%d", len(args)-1, len(args)))
	}
	if search != "" {
		args = append(args, "%"+search+"%")
		idx := len(args)
		where = append(where, fmt.Sprintf("(LOWER(action) LIKE $%d OR LOWER(COALESCE(actor_name, '')) LIKE $%d OR LOWER(COALESCE(actor_email, '')) LIKE $%d OR LOWER(summary) LIKE $%d)", idx, idx, idx, idx))
	}

	whereSQL := strings.Join(where, " AND ")
	var total int
	if err := s.pool.QueryRow(ctx, fmt.Sprintf(`%s SELECT COUNT(*)::int FROM unified WHERE %s`, baseCTE, whereSQL), args...).Scan(&total); err != nil {
		return nil, fmt.Errorf("counting unified audit logs: %w", err)
	}

	args = append(args, limit, offset)
	rows, err := s.pool.Query(ctx, fmt.Sprintf(`
		%s
		SELECT
			id, domain, org_id::text, actor_id, actor_name, actor_email, actor_role,
			action, severity, module, resource_type, resource_id, from_status, to_status,
			summary, ip_address, raw_meta, created_at
		FROM unified
		WHERE %s
		ORDER BY created_at DESC
		LIMIT $%d OFFSET $%d`, baseCTE, whereSQL, len(args)-1, len(args)), args...)
	if err != nil {
		return nil, fmt.Errorf("querying unified audit logs: %w", err)
	}
	defer rows.Close()

	items := make([]AuditLogEntryDto, 0, min(limit, max(0, total-offset)))
	for rows.Next() {
		var item AuditLogEntryDto
		var rawMeta *string
		var createdAt time.Time
		if err := rows.Scan(
			&item.ID, &item.Domain, &item.OrgID, &item.ActorID, &item.ActorName, &item.ActorEmail, &item.ActorRole,
			&item.Action, &item.Severity, &item.Module, &item.ResourceType, &item.ResourceID,
			&item.FromStatus, &item.ToStatus, &item.Summary, &item.IPAddress, &rawMeta, &createdAt,
		); err != nil {
			return nil, fmt.Errorf("scanning audit log entry: %w", err)
		}
		if rawMeta != nil && strings.TrimSpace(*rawMeta) != "" {
			var parsed map[string]any
			if json.Unmarshal([]byte(*rawMeta), &parsed) == nil {
				item.Metadata = parsed
			}
		}
		item.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating audit logs: %w", err)
	}

	return &httpx.PageResponse[AuditLogEntryDto]{
		Data: items,
		Meta: httpx.PageMeta{
			Total:   total,
			Limit:   limit,
			Offset:  offset,
			HasMore: offset+len(items) < total,
		},
	}, nil
}

func (s *Service) IngestUIClicks(ctx context.Context, caller *middleware.CallerIdentity, clientIP, userAgent string, events []UIClickEventInput) (*IngestUIClicksResultDto, error) {
	if len(events) == 0 {
		return &IngestUIClicksResultDto{Recorded: 0}, nil
	}

	var ipPtr *string
	if trimmedIP := strings.TrimSpace(clientIP); trimmedIP != "" {
		ipPtr = &trimmedIP
	}
	var uaPtr *string
	if trimmedUA := strings.TrimSpace(userAgent); trimmedUA != "" {
		if len(trimmedUA) > 512 {
			trimmedUA = trimmedUA[:512]
		}
		uaPtr = &trimmedUA
	}

	batch := &pgx.Batch{}
	recorded := 0
	now := s.clock.Now()

	for _, ev := range events {
		action := strings.TrimSpace(ev.Action)
		if action == "" {
			continue
		}

		mod := "ui"
		if ev.Module != nil && strings.TrimSpace(*ev.Module) != "" {
			mod = strings.TrimSpace(*ev.Module)
		} else if ev.PagePath != nil {
			pathPart, _, _ := strings.Cut(strings.TrimSpace(*ev.PagePath), "?")
			for seg := range strings.SplitSeq(pathPart, "/") {
				if seg != "" {
					mod = seg
					break
				}
			}
		}

		sens := ""
		if ev.Sensitivity != nil {
			sVal := strings.ToLower(strings.TrimSpace(*ev.Sensitivity))
			if sVal == "sensitive" || sVal == "standard" {
				sens = sVal
			}
		}
		if sens == "" {
			sens = classifySensitivity(action, mod, ev.ButtonLabel, ev.PagePath, ev.ResourceType)
		}
		if sens != "sensitive" {
			continue
		}

		occurredAt := now
		if ev.OccurredAt != nil && strings.TrimSpace(*ev.OccurredAt) != "" {
			if parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(*ev.OccurredAt)); err == nil {
				occurredAt = parsed
			}
		}

		var metaJSON *string
		if len(ev.Metadata) > 0 {
			if b, err := json.Marshal(ev.Metadata); err == nil {
				str := string(b)
				metaJSON = &str
			}
		}

		batch.Queue(`
			INSERT INTO activity_logs (
				org_id, actor_id, actor_email, actor_role, source, sensitivity,
				module, action, resource_type, resource_id, button_label, page_path,
				ip_address, user_agent, metadata, created_at
			) VALUES (
				$1, $2, $3, $4, 'ui_click', 'sensitive',
				$5, $6, $7, $8, $9, $10,
				$11, $12, $13::jsonb, $14
			)`,
			caller.OrgID, caller.UserID, caller.Email, caller.Role,
			mod, action, ev.ResourceType, ev.ResourceID, ev.ButtonLabel, ev.PagePath,
			ipPtr, uaPtr, metaJSON, occurredAt,
		)
		recorded++
	}

	if recorded > 0 {
		br := s.pool.SendBatch(ctx, batch)
		if err := br.Close(); err != nil {
			return nil, fmt.Errorf("recording sensitive UI click batch: %w", err)
		}
	}

	return &IngestUIClicksResultDto{Recorded: recorded}, nil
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
	auditRoles := []string{"superadmin", "admin", "hr", "director", "c_level", "manager"}

	huma.Register(api, huma.Operation{
		OperationID: "listAuditLogs",
		Method:      http.MethodGet,
		Path:        "/api/v1/audit-logs",
		Summary:     "Unified paginated audit stream across leave, attendance, security, and sensitive UI logs",
		Tags:        []string{"Audit"},
		Security:    sec,
	}, func(ctx context.Context, input *ListAuditLogsInput) (*ListAuditLogsOutput, error) {
		caller, err := h.guard.Authorize(ctx, auditRoles, []string{"audit:view", "leaves:approve", "leaves:override"})
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ListUnified(ctx, caller, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListAuditLogsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "ingestUIClicks",
		Method:        http.MethodPost,
		Path:          "/api/v1/audit-logs/ui-clicks",
		Summary:       "Batch-ingest sensitive UI button and workflow interaction telemetry",
		Tags:          []string{"Audit"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *IngestUIClicksInput) (*IngestUIClicksOutput, error) {
		caller, err := h.guard.RequireAuthenticated(ctx)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.IngestUIClicks(ctx, caller, httpx.ClientIPFromContext(ctx), input.UserAgent, input.Body.Events)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &IngestUIClicksOutput{Body: httpx.Response[IngestUIClicksResultDto]{Data: *res}}, nil
	})
}
