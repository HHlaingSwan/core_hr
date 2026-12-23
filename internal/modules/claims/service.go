package claims

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
	"github.com/HHlaingSwan/core_hr/internal/platform/timeutil"
)

type Service struct {
	pool  *pgxpool.Pool
	clock *timeutil.Clock
}

func NewService(pool *pgxpool.Pool, clock *timeutil.Clock) *Service {
	return &Service{pool: pool, clock: clock}
}

func normalizeClaimStatusFilter(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" || strings.EqualFold(s, "all") {
		return "", nil
	}
	switch strings.ToLower(s) {
	case "submitted", "pending":
		return "Submitted", nil
	case "approved":
		return "Approved", nil
	case "rejected":
		return "Rejected", nil
	case "reimbursed", "paid":
		return "Reimbursed", nil
	default:
		return "", httpx.ValidationError("Invalid status filter; must be Submitted, Approved, Rejected, or Reimbursed")
	}
}

func resolveReviewTargetStatus(action, status string) (string, error) {
	candidate := strings.ToLower(strings.TrimSpace(action))
	if candidate == "" {
		candidate = strings.ToLower(strings.TrimSpace(status))
	}
	switch candidate {
	case "approve", "approved":
		return "Approved", nil
	case "reject", "rejected":
		return "Rejected", nil
	case "reimburse", "reimbursed":
		return "Reimbursed", nil
	default:
		return "", httpx.ValidationError("Review action must be 'approve', 'reject', or 'reimburse' (or status Approved/Rejected/Reimbursed)")
	}
}

func hasOrgWideClaimsScope(caller *middleware.CallerIdentity) bool {
	if caller.IsOrgAdmin {
		return true
	}
	role := strings.ToLower(strings.TrimSpace(caller.Role))
	if slices.Contains([]string{"admin", "hr", "payroll", "finance", "director", "c_level"}, role) {
		return true
	}
	return caller.HasPermission("payroll:process", "employees:manage")
}

func (s *Service) ListMyClaims(ctx context.Context, caller *middleware.CallerIdentity, in *ListMyClaimsInput) (*httpx.PageResponse[ClaimDto], error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	statusFilter, err := normalizeClaimStatusFilter(in.Status)
	if err != nil {
		return nil, err
	}
	limit := max(1, min(100, in.Limit))
	offset := max(0, in.Offset)

	return s.queryClaims(ctx, orgID, &caller.UserID, nil, statusFilter, "", limit, offset)
}

func (s *Service) ListOrgClaims(ctx context.Context, caller *middleware.CallerIdentity, in *ListOrgClaimsInput) (*httpx.PageResponse[ClaimDto], error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin {
		return nil, httpx.Forbidden("Standard Employee accounts cannot access organization-wide expense claims; use /api/v1/claims/me")
	}

	statusFilter, err := normalizeClaimStatusFilter(in.Status)
	if err != nil {
		return nil, err
	}

	var filterUserID *uuid.UUID
	if trimmed := strings.TrimSpace(in.UserID); trimmed != "" {
		parsed, parseErr := uuid.Parse(trimmed)
		if parseErr != nil {
			return nil, httpx.ValidationError("Invalid userId UUID filter")
		}
		filterUserID = &parsed
	}

	var managerScopeID *uuid.UUID
	if !hasOrgWideClaimsScope(caller) {
		managerScopeID = &caller.UserID
	}

	limit := max(1, min(100, in.Limit))
	offset := max(0, in.Offset)

	return s.queryClaims(ctx, orgID, filterUserID, managerScopeID, statusFilter, strings.TrimSpace(in.Search), limit, offset)
}

func (s *Service) queryClaims(
	ctx context.Context,
	orgID uuid.UUID,
	userID *uuid.UUID,
	managerID *uuid.UUID,
	status string,
	search string,
	limit, offset int,
) (*httpx.PageResponse[ClaimDto], error) {
	args := []any{orgID}
	where := []string{"c.org_id = $1"}

	if userID != nil {
		args = append(args, *userID)
		where = append(where, fmt.Sprintf("c.user_id = $%d", len(args)))
	}
	if managerID != nil {
		args = append(args, *managerID)
		where = append(where, fmt.Sprintf("u.manager_id = $%d", len(args)))
	}
	if status != "" {
		args = append(args, status)
		where = append(where, fmt.Sprintf("c.status = $%d", len(args)))
	}
	if search != "" {
		args = append(args, "%"+strings.ToLower(search)+"%")
		idx := len(args)
		where = append(where, fmt.Sprintf("(LOWER(u.name) LIKE $%d OR LOWER(u.employee_code) LIKE $%d OR LOWER(c.title) LIKE $%d)", idx, idx, idx))
	}

	whereSQL := strings.Join(where, " AND ")

	var total int
	countSQL := fmt.Sprintf(`
		SELECT COUNT(*)::int
		FROM expense_claims c
		INNER JOIN users u ON u.id = c.user_id
		WHERE %s`, whereSQL)
	if err := s.pool.QueryRow(ctx, countSQL, args...).Scan(&total); err != nil {
		return nil, fmt.Errorf("counting expense claims: %w", err)
	}

	args = append(args, limit, offset)
	listSQL := fmt.Sprintf(`
		SELECT
			c.id::text,
			c.org_id::text,
			c.user_id::text,
			u.name,
			u.employee_code,
			COALESCE(u.department_name, 'General'),
			c.title,
			c.category,
			c.amount::float8,
			c.currency,
			c.expense_date::text,
			c.receipt_url,
			c.status,
			c.notes,
			c.created_at
		FROM expense_claims c
		INNER JOIN users u ON u.id = c.user_id
		WHERE %s
		ORDER BY c.created_at DESC
		LIMIT $%d OFFSET $%d`, whereSQL, len(args)-1, len(args))

	rows, err := s.pool.Query(ctx, listSQL, args...)
	if err != nil {
		return nil, fmt.Errorf("querying expense claims: %w", err)
	}
	defer rows.Close()

	items := make([]ClaimDto, 0, min(limit, max(0, total-offset)))
	for rows.Next() {
		var item ClaimDto
		var createdAt time.Time
		if err := rows.Scan(
			&item.ID,
			&item.OrgID,
			&item.UserID,
			&item.EmployeeName,
			&item.EmployeeCode,
			&item.Department,
			&item.Title,
			&item.Category,
			&item.Amount,
			&item.Currency,
			&item.ExpenseDate,
			&item.ReceiptURL,
			&item.Status,
			&item.Notes,
			&createdAt,
		); err != nil {
			return nil, fmt.Errorf("scanning expense claim: %w", err)
		}
		item.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating expense claims: %w", err)
	}

	return &httpx.PageResponse[ClaimDto]{
		Data: items,
		Meta: httpx.PageMeta{
			Total:   total,
			Limit:   limit,
			Offset:  offset,
			HasMore: offset+len(items) < total,
		},
	}, nil
}

func (s *Service) CreateClaim(ctx context.Context, caller *middleware.CallerIdentity, body *CreateClaimBody) (*ClaimDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}

	title := strings.TrimSpace(body.Title)
	category := strings.TrimSpace(body.Category)
	if title == "" || category == "" {
		return nil, httpx.ValidationError("title and category are required")
	}
	if body.Amount <= 0 || body.Amount > 9999999999.99 {
		return nil, httpx.ValidationError("Amount must be a positive number in MMK")
	}
	if _, err := timeutil.ParseISODate(strings.TrimSpace(body.ExpenseDate)); err != nil {
		return nil, httpx.ValidationError("expenseDate must be a valid YYYY-MM-DD date")
	}

	var receiptURL *string
	if body.ReceiptURL != nil && strings.TrimSpace(*body.ReceiptURL) != "" {
		if len(*body.ReceiptURL) > 2048 || strings.HasPrefix(strings.TrimSpace(*body.ReceiptURL), "data:") {
			return nil, httpx.ValidationError("Inline base64 data URLs are not accepted; upload receipt via /api/v1/uploads/presign first")
		}
		trimmed := strings.TrimSpace(*body.ReceiptURL)
		receiptURL = &trimmed
	}

	var notes *string
	if body.Notes != nil && strings.TrimSpace(*body.Notes) != "" {
		trimmed := strings.TrimSpace(*body.Notes)
		notes = &trimmed
	}

	var created ClaimDto
	var createdAt time.Time
	err = s.pool.QueryRow(ctx, `
		WITH inserted AS (
			INSERT INTO expense_claims (org_id, user_id, title, category, amount, currency, expense_date, receipt_url, status, notes)
			VALUES ($1, $2, $3, $4, ROUND($5::numeric, 2), 'MMK', $6::date, $7, 'Submitted', $8)
			RETURNING *
		)
		SELECT
			i.id::text,
			i.org_id::text,
			i.user_id::text,
			u.name,
			u.employee_code,
			COALESCE(u.department_name, 'General'),
			i.title,
			i.category,
			i.amount::float8,
			i.currency,
			i.expense_date::text,
			i.receipt_url,
			i.status,
			i.notes,
			i.created_at
		FROM inserted i
		INNER JOIN users u ON u.id = i.user_id`,
		orgID,
		caller.UserID,
		title,
		category,
		body.Amount,
		strings.TrimSpace(body.ExpenseDate),
		receiptURL,
		notes,
	).Scan(
		&created.ID,
		&created.OrgID,
		&created.UserID,
		&created.EmployeeName,
		&created.EmployeeCode,
		&created.Department,
		&created.Title,
		&created.Category,
		&created.Amount,
		&created.Currency,
		&created.ExpenseDate,
		&created.ReceiptURL,
		&created.Status,
		&created.Notes,
		&createdAt,
	)
	if err != nil {
		return nil, fmt.Errorf("inserting expense claim: %w", err)
	}
	created.CreatedAt = createdAt.UTC().Format(time.RFC3339)
	return &created, nil
}

func (s *Service) ReviewClaim(ctx context.Context, caller *middleware.CallerIdentity, claimID uuid.UUID, body *ReviewClaimBody) (*ClaimDto, error) {
	orgID, err := caller.RequireOrgID()
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(caller.Role, "employee") && !caller.IsOrgAdmin {
		return nil, httpx.Forbidden("Standard Employee accounts cannot review expense claims")
	}

	targetStatus, err := resolveReviewTargetStatus(body.Action, body.Status)
	if err != nil {
		return nil, err
	}

	var updated ClaimDto
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var claimUserID uuid.UUID
		var currentStatus string
		var existingNotes *string
		var managerID *uuid.UUID

		err := tx.QueryRow(ctx, `
			SELECT c.user_id, c.status, c.notes, u.manager_id
			FROM expense_claims c
			INNER JOIN users u ON u.id = c.user_id
			WHERE c.id = $1 AND c.org_id = $2
			FOR UPDATE OF c`,
			claimID, orgID,
		).Scan(&claimUserID, &currentStatus, &existingNotes, &managerID)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return httpx.NotFound("Expense claim not found")
			}
			return fmt.Errorf("locking expense claim: %w", err)
		}

		if claimUserID == caller.UserID && !caller.IsOrgAdmin {
			return httpx.Forbidden("Self-approval of your own expense claim is not permitted")
		}

		if !hasOrgWideClaimsScope(caller) {
			if managerID == nil || *managerID != caller.UserID {
				return httpx.Forbidden("You can only review expense claims submitted by your direct reports")
			}
		}

		if currentStatus == "Rejected" && targetStatus == "Reimbursed" {
			return httpx.Conflict("INVALID_CLAIM_TRANSITION", "Cannot reimburse a rejected expense claim")
		}

		finalNotes := existingNotes
		if body.Notes != nil {
			trimmed := strings.TrimSpace(*body.Notes)
			if trimmed == "" {
				finalNotes = nil
			} else {
				finalNotes = &trimmed
			}
		}

		var createdAt time.Time
		err = tx.QueryRow(ctx, `
			WITH upd AS (
				UPDATE expense_claims
				SET status = $3, notes = $4
				WHERE id = $1 AND org_id = $2
				RETURNING *
			)
			SELECT
				c.id::text,
				c.org_id::text,
				c.user_id::text,
				u.name,
				u.employee_code,
				COALESCE(u.department_name, 'General'),
				c.title,
				c.category,
				c.amount::float8,
				c.currency,
				c.expense_date::text,
				c.receipt_url,
				c.status,
				c.notes,
				c.created_at
			FROM upd c
			INNER JOIN users u ON u.id = c.user_id`,
			claimID, orgID, targetStatus, finalNotes,
		).Scan(
			&updated.ID,
			&updated.OrgID,
			&updated.UserID,
			&updated.EmployeeName,
			&updated.EmployeeCode,
			&updated.Department,
			&updated.Title,
			&updated.Category,
			&updated.Amount,
			&updated.Currency,
			&updated.ExpenseDate,
			&updated.ReceiptURL,
			&updated.Status,
			&updated.Notes,
			&createdAt,
		)
		if err != nil {
			return fmt.Errorf("updating expense claim status: %w", err)
		}
		updated.CreatedAt = createdAt.UTC().Format(time.RFC3339)

		// Notify the claimant inside the same transaction
		metaJSON, _ := json.Marshal(map[string]any{
			"claimId":     updated.ID,
			"status":      updated.Status,
			"actionRoute": "/claims",
		})
		_, _ = tx.Exec(ctx, `
			INSERT INTO notifications (user_id, org_id, category, title, body, data)
			VALUES ($1, $2, 'claims', $3, $4, $5::jsonb)`,
			claimUserID,
			orgID,
			fmt.Sprintf("Expense Claim %s", updated.Status),
			fmt.Sprintf("Your claim %q (%.0f %s) has been marked as %s.", updated.Title, updated.Amount, updated.Currency, updated.Status),
			string(metaJSON),
		)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &updated, nil
}
