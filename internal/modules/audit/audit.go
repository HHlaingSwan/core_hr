package audit

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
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
	RequestCode  *string        `json:"requestCode,omitempty"`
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
				CASE
					WHEN l.action IN ('HR_OVERRIDE_APPROVE', 'HR_OVERRIDE_REJECT') THEN 'sensitive'
					ELSE 'info'
				END AS severity,
				'leaves'::text AS module,
				'leave_request'::text AS resource_type,
				l.request_id::text AS resource_id,
				lr.code AS request_code,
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
				CASE
					WHEN a.action = 'MOCK_GPS_BLOCKED' OR COALESCE(a.severity, '') IN ('warning', 'critical') THEN 'warning'
					ELSE COALESCE(a.severity, 'info')
				END AS severity,
				'attendance'::text AS module,
				'attendance_record'::text AS resource_type,
				a.target_user_id::text AS resource_id,
				a.action AS request_code,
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
				COALESCE(u.role, ac.actor_role) AS actor_role,
				ac.action,
				CASE
					WHEN ac.status_code = 403
						OR ac.action IN ('UNAUTHORIZED_ACCESS_BLOCKED', 'UNAUTHORIZED_ROUTE_BLOCKED', 'ACCESS_DENIED')
						OR (COALESCE(u.role, ac.actor_role, '') = 'employee' AND ac.action LIKE 'click:%' AND (ac.action LIKE '%permission%' OR ac.action LIKE '%role%' OR ac.action LIKE '%audit%' OR ac.action LIKE '%payroll%' OR ac.action LIKE '%delete%' OR ac.action LIKE '%override%'))
					THEN 'warning'
					ELSE ac.sensitivity
				END AS severity,
				COALESCE(ac.module, 'system') AS module,
				ac.resource_type,
				ac.resource_id,
				UPPER(COALESCE(ac.module, 'SYSTEM')) AS request_code,
				NULL::text AS from_status,
				CASE
					WHEN ac.status_code = 403 OR ac.action IN ('UNAUTHORIZED_ACCESS_BLOCKED', 'UNAUTHORIZED_ROUTE_BLOCKED', 'ACCESS_DENIED') THEN 'BLOCKED (403)'
					ELSE NULL::text
				END AS to_status,
				COALESCE(NULLIF(ac.button_label, ''), ac.action) AS summary,
				ac.ip_address,
				NULL::text AS raw_meta,
				ac.created_at AS created_at
			FROM activity_logs ac
			LEFT JOIN users u ON u.id = ac.actor_id
			WHERE (
				ac.status_code = 403
				OR ac.action IN ('UNAUTHORIZED_ACCESS_BLOCKED', 'UNAUTHORIZED_ROUTE_BLOCKED', 'ACCESS_DENIED')
				OR (
					COALESCE(ac.http_method, 'POST') NOT IN ('GET', 'HEAD', 'OPTIONS')
					AND ac.action NOT LIKE 'GET %'
					AND ac.action NOT LIKE 'HEAD %'
				)
			)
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
			action, severity, module, resource_type, resource_id, request_code, from_status, to_status,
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
			&item.Action, &item.Severity, &item.Module, &item.ResourceType, &item.ResourceID, &item.RequestCode,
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

type auditStatusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *auditStatusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

func describeRestrictedAPITarget(cleanPath, method string) string {
	switch {
	case strings.HasPrefix(cleanPath, "/api/v1/audit-logs"):
		return "System Audit Logs (restricted to HR & Organization Admin)"
	case strings.HasPrefix(cleanPath, "/api/v1/roles") || strings.HasPrefix(cleanPath, "/api/v1/access-rules"):
		return "Roles & Permissions configuration (restricted to Organization Admin)"
	case strings.HasPrefix(cleanPath, "/api/v1/payroll"):
		return "Payroll & Compensation records (restricted to HR, Finance & Organization Admin)"
	case strings.HasPrefix(cleanPath, "/api/v1/leaves/records"):
		return "Organization Leave Records (restricted to HR & Organization Admin)"
	case strings.HasPrefix(cleanPath, "/api/v1/leaves/policies") || strings.HasPrefix(cleanPath, "/api/v1/leaves/holidays"):
		return "Organization Leave Policies & Holidays (restricted to HR & Organization Admin)"
	case strings.HasPrefix(cleanPath, "/api/v1/leaves/") && strings.Contains(cleanPath, "/review"):
		return "Leave Approval decision (restricted to assigned Line Manager, HR & Organization Admin)"
	case strings.HasPrefix(cleanPath, "/api/v1/employees"):
		if method == http.MethodGet {
			return "Employee Directory / confidential profile data (restricted to HR & Organization Admin)"
		}
		return "Employee management / account modification (restricted to HR & Organization Admin)"
	case strings.HasPrefix(cleanPath, "/api/v1/attendance/records/manual-override") ||
		strings.HasPrefix(cleanPath, "/api/v1/attendance/records/bulk-override") ||
		strings.HasPrefix(cleanPath, "/api/v1/branches") ||
		strings.HasPrefix(cleanPath, "/api/v1/attendance/shifts") ||
		strings.HasPrefix(cleanPath, "/api/v1/organization/attendance-settings"):
		return "Attendance administration & overrides (restricted to HR & Organization Admin)"
	case strings.HasPrefix(cleanPath, "/api/v1/superadmin"):
		return "Platform Administration (restricted to Platform SuperAdmin)"
	default:
		return fmt.Sprintf("restricted endpoint %s %s (insufficient role permissions)", method, cleanPath)
	}
}

func describeMutatingAPIAction(method, cleanPath string, statusCode int) (module, action, summary string, ok bool) {
	trimmed := strings.TrimPrefix(cleanPath, "/api/v1/")
	seg, _, _ := strings.Cut(trimmed, "/")
	if seg == "" {
		seg = "system"
	}

	if statusCode == http.StatusForbidden {
		verb := "modify"
		if method == http.MethodGet {
			verb = "view"
		}
		return seg, "UNAUTHORIZED_ACCESS_BLOCKED", fmt.Sprintf("Security warning: Unauthorized attempt to %s %s. Request blocked (403).", verb, describeRestrictedAPITarget(cleanPath, method)), true
	}

	switch {
	case strings.HasPrefix(cleanPath, "/api/v1/employees"):
		switch {
		case strings.Contains(cleanPath, "/bulk") && method == http.MethodPost:
			return "employees", "EMPLOYEES_BULK_IMPORT", "Bulk imported employees", true
		case strings.Contains(cleanPath, "/reset-password") && method == http.MethodPost:
			return "employees", "PASSWORD_RESET", fmt.Sprintf("Reset employee password (%s)", cleanPath), true
		case strings.Contains(cleanPath, "/leave-balances") && (method == http.MethodPut || method == http.MethodPatch):
			return "employees", "LEAVE_QUOTA_UPDATED", fmt.Sprintf("Updated employee leave entitlements (%s)", cleanPath), true
		case strings.Contains(cleanPath, "/compensation") && (method == http.MethodPut || method == http.MethodPatch):
			return "employees", "COMPENSATION_UPDATED", fmt.Sprintf("Updated employee compensation (%s)", cleanPath), true
		case method == http.MethodPost:
			return "employees", "EMPLOYEE_CREATED", "Provisioned new employee account", true
		case method == http.MethodPut || method == http.MethodPatch:
			return "employees", "EMPLOYEE_UPDATED", fmt.Sprintf("Updated employee profile or status (%s)", cleanPath), true
		case method == http.MethodDelete:
			return "employees", "EMPLOYEE_DELETED", fmt.Sprintf("Deleted employee account (%s)", cleanPath), true
		}
	case strings.HasPrefix(cleanPath, "/api/v1/claims"):
		if strings.Contains(cleanPath, "/review") || strings.Contains(cleanPath, "/reimburse") {
			return "claims", "CLAIM_REVIEWED", fmt.Sprintf("Reviewed expense claim (%s)", cleanPath), true
		}
		if method == http.MethodPost {
			return "claims", "CLAIM_SUBMITTED", "Submitted expense claim", true
		}
	case strings.HasPrefix(cleanPath, "/api/v1/payroll"):
		return "payroll", "PAYROLL_PROCESSED", fmt.Sprintf("Executed payroll action (%s %s)", method, cleanPath), true
	case strings.HasPrefix(cleanPath, "/api/v1/roles") || strings.HasPrefix(cleanPath, "/api/v1/access-rules"):
		return "roles", "RBAC_UPDATED", fmt.Sprintf("Updated role or module permissions (%s %s)", method, cleanPath), true
	case strings.HasPrefix(cleanPath, "/api/v1/leaves/policies"):
		return "leaves", "LEAVE_POLICY_UPDATED", "Updated organization leave policies", true
	case strings.HasPrefix(cleanPath, "/api/v1/leaves/holidays"):
		act := "HOLIDAY_CREATED"
		if method == http.MethodDelete {
			act = "HOLIDAY_DELETED"
		}
		return "leaves", act, fmt.Sprintf("Updated public holiday calendar (%s %s)", method, cleanPath), true
	case strings.HasPrefix(cleanPath, "/api/v1/announcements"):
		act := "ANNOUNCEMENT_UPDATED"
		if method == http.MethodPost {
			act = "ANNOUNCEMENT_PUBLISHED"
		} else if method == http.MethodDelete {
			act = "ANNOUNCEMENT_DELETED"
		}
		return "announcements", act, fmt.Sprintf("Managed company announcement (%s %s)", method, cleanPath), true
	case strings.HasPrefix(cleanPath, "/api/v1/branches") ||
		strings.HasPrefix(cleanPath, "/api/v1/attendance/shifts") ||
		strings.HasPrefix(cleanPath, "/api/v1/organization/attendance-settings"):
		return "attendance", "ATTENDANCE_CONFIG_UPDATED", fmt.Sprintf("Updated attendance configuration (%s %s)", method, cleanPath), true
	case strings.HasPrefix(cleanPath, "/api/v1/departments"):
		return "departments", "DEPARTMENT_UPDATED", fmt.Sprintf("Updated department directory (%s %s)", method, cleanPath), true
	}

	return "", "", "", false
}

// ActivityMiddleware records sensitive mutating API calls into activity_logs without duplicating
// dedicated leave_audit_logs, attendance_audit_logs, or superadmin platform logs.
func (s *Service) ActivityMiddleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			method := strings.ToUpper(r.Method)
			cleanPath := r.URL.Path

			if method == http.MethodHead ||
				method == http.MethodOptions ||
				!strings.HasPrefix(cleanPath, "/api/v1/") {
				next.ServeHTTP(w, r)
				return
			}

			start := time.Now()
			rec := &auditStatusRecorder{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(rec, r)

			// Capture all 403 Forbidden security violations (including GET probes to /api/v1/audit-logs, /api/v1/roles, etc.)
			if rec.status != http.StatusForbidden {
				if method == http.MethodGet ||
					rec.status >= 400 ||
					strings.HasPrefix(cleanPath, "/api/v1/audit-logs") ||
					strings.HasPrefix(cleanPath, "/api/v1/superadmin") ||
					strings.HasPrefix(cleanPath, "/api/v1/auth/") ||
					strings.HasPrefix(cleanPath, "/api/v1/notifications") {
					return
				}
			}

			mod, action, summary, ok := describeMutatingAPIAction(method, cleanPath, rec.status)
			if !ok {
				return
			}

			claims, hasClaims := middleware.ClaimsFromContext(r.Context())
			var orgUUID, actorUUID *uuid.UUID
			var actorEmail, actorRole *string
			if hasClaims {
				if parsedOrg, err := uuid.Parse(claims.OrgID); err == nil {
					orgUUID = &parsedOrg
				}
				if parsedUser, err := uuid.Parse(claims.UserID); err == nil {
					actorUUID = &parsedUser
				}
				if claims.Email != "" {
					e := claims.Email
					actorEmail = &e
				}
				if claims.Role != "" {
					rl := claims.Role
					actorRole = &rl
				}
			}

			var ipPtr *string
			if ip := strings.TrimSpace(httpx.ClientIPFromContext(r.Context())); ip != "" {
				ipPtr = &ip
			}
			var uaPtr *string
			if ua := strings.TrimSpace(r.UserAgent()); ua != "" {
				if len(ua) > 300 {
					ua = ua[:300]
				}
				uaPtr = &ua
			}
			durationMs := int(time.Since(start).Milliseconds())
			statusCode := rec.status
			now := s.clock.Now()

			go func() {
				writeCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				_, _ = s.pool.Exec(writeCtx, `
					INSERT INTO activity_logs (
						org_id, actor_id, actor_email, actor_role, source, sensitivity,
						module, action, button_label, page_path, http_method, status_code,
						duration_ms, ip_address, user_agent, created_at
					) VALUES (
						$1, $2, $3, $4, 'api_call', 'sensitive',
						$5, $6, $7, $8, $9, $10,
						$11, $12, $13, $14
					)`,
					orgUUID, actorUUID, actorEmail, actorRole,
					mod, action, summary, cleanPath, method, statusCode,
					durationMs, ipPtr, uaPtr, now,
				)
			}()
		})
	}
}

// RunRetentionSweep deletes expired rows across activity_logs, leave_audit_logs, and attendance_audit_logs
// using set-based SQL cutoffs.
func (s *Service) RunRetentionSweep(ctx context.Context, activityDays, hrAuditDays int) error {
	if activityDays < 7 {
		activityDays = 90
	}
	if hrAuditDays < 30 {
		hrAuditDays = 365
	}
	now := s.clock.Now()
	activityCutoff := now.AddDate(0, 0, -activityDays)
	hrAuditCutoff := now.AddDate(0, 0, -hrAuditDays)

	if _, err := s.pool.Exec(ctx, `DELETE FROM activity_logs WHERE created_at < $1`, activityCutoff); err != nil {
		return fmt.Errorf("pruning activity_logs: %w", err)
	}
	if _, err := s.pool.Exec(ctx, `DELETE FROM leave_audit_logs WHERE created_at < $1`, hrAuditCutoff); err != nil {
		return fmt.Errorf("pruning leave_audit_logs: %w", err)
	}
	if _, err := s.pool.Exec(ctx, `DELETE FROM attendance_audit_logs WHERE created_at < $1`, hrAuditCutoff); err != nil {
		return fmt.Errorf("pruning attendance_audit_logs: %w", err)
	}
	return nil
}

// StartRetentionWorker schedules RunRetentionSweep 30 seconds after startup and every 24 hours thereafter.
func (s *Service) StartRetentionWorker(ctx context.Context, logger *slog.Logger, activityDays, hrAuditDays int) {
	runOnce := func() {
		sweepCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		if err := s.RunRetentionSweep(sweepCtx, activityDays, hrAuditDays); err != nil && ctx.Err() == nil && logger != nil {
			logger.Warn("audit retention sweep encountered error", slog.Any("err", err))
		}
	}

	bootTimer := time.NewTimer(30 * time.Second)
	defer bootTimer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-bootTimer.C:
		runOnce()
	}

	ticker := time.NewTicker(24 * time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			runOnce()
		}
	}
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
	auditRoles := []string{"superadmin"}

	huma.Register(api, huma.Operation{
		OperationID: "listAuditLogs",
		Method:      http.MethodGet,
		Path:        "/api/v1/audit-logs",
		Summary:     "Unified paginated audit stream across leave, attendance, security, and sensitive UI logs",
		Tags:        []string{"Audit"},
		Security:    sec,
	}, func(ctx context.Context, input *ListAuditLogsInput) (*ListAuditLogsOutput, error) {
		caller, err := h.guard.Authorize(ctx, auditRoles, []string{"audit:view"})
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
