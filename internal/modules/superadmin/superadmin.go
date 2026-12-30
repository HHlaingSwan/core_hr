package superadmin

import (
	"context"
	"crypto/rand"
	"encoding/hex"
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
	"golang.org/x/crypto/bcrypt"

	"github.com/HHlaingSwan/core_hr/internal/modules/rbac"
	"github.com/HHlaingSwan/core_hr/internal/platform/database"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
	"github.com/HHlaingSwan/core_hr/internal/platform/middleware"
)

type PlatformMetricsDto struct {
	TotalOrganizations     int `json:"totalOrganizations"`
	ActiveOrganizations    int `json:"activeOrganizations"`
	SuspendedOrganizations int `json:"suspendedOrganizations"`
	TotalUsers             int `json:"totalUsers"`
	ActiveUsers            int `json:"activeUsers"`
}

type GetMetricsInput struct{}

type GetMetricsOutput struct {
	Body httpx.Response[PlatformMetricsDto]
}

type PlatformOrgDto struct {
	ID           string  `json:"id"`
	Name         string  `json:"name"`
	Code         string  `json:"code"`
	Currency     string  `json:"currency"`
	Status       string  `json:"status"`
	Plan         string  `json:"plan"`
	MaxEmployees int     `json:"maxEmployees"`
	TaxID        *string `json:"taxId"`
	Phone        *string `json:"phone"`
	Address      *string `json:"address"`
	Version      int     `json:"version"`
	UserCount    int     `json:"userCount"`
	AdminName    *string `json:"adminName"`
	AdminEmail   *string `json:"adminEmail"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

type ListOrgsInput struct {
	Status string `query:"status" doc:"Optional filter: active, suspended, trial"`
	Search string `query:"search" doc:"Optional search across organization name or code"`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"100"`
	Offset int    `query:"offset" default:"0" minimum:"0"`
}

type ListOrgsOutput struct {
	Body httpx.PageResponse[PlatformOrgDto]
}

type ProvisionOrgBody struct {
	OrgName       string  `json:"orgName" minLength:"2" maxLength:"150"`
	OrgCode       string  `json:"orgCode" minLength:"2" maxLength:"24"`
	AdminName     string  `json:"adminName,omitempty" default:"Org Admin"`
	AdminEmail    string  `json:"adminEmail" format:"email"`
	AdminPassword string  `json:"adminPassword" minLength:"8" maxLength:"128"`
	Plan          string  `json:"plan,omitempty" default:"standard" doc:"starter, standard, or enterprise"`
	MaxEmployees  int     `json:"maxEmployees,omitempty" default:"50"`
	TaxID         *string `json:"taxId,omitempty"`
	Phone         *string `json:"phone,omitempty"`
	Address       *string `json:"address,omitempty"`
	OfficeName    *string `json:"officeName,omitempty"`
	OfficeLat     *string `json:"officeLat,omitempty"`
	OfficeLng     *string `json:"officeLng,omitempty"`
	OfficeRadius  int     `json:"officeRadius,omitempty" default:"300"`
}

type ProvisionOrgInput struct {
	Body ProvisionOrgBody
}

type ProvisionedAdminDto struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	Email              string `json:"email"`
	EmployeeCode       string `json:"employeeCode"`
	MustChangePassword bool   `json:"mustChangePassword"`
}

type ProvisionOrgResultDto struct {
	Organization PlatformOrgDto      `json:"organization"`
	AdminUser    ProvisionedAdminDto `json:"adminUser"`
}

type ProvisionOrgOutput struct {
	Body httpx.Response[ProvisionOrgResultDto]
}

type UpdateOrgStatusBody struct {
	Status  string `json:"status" doc:"active, suspended, or trial"`
	Version *int   `json:"version,omitempty" doc:"Optional optimistic concurrency control version"`
}

type UpdateOrgStatusInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateOrgStatusBody
}

type SingleOrgOutput struct {
	Body httpx.Response[PlatformOrgDto]
}

type UpdateOrgPlanBody struct {
	Plan         string `json:"plan" doc:"starter, standard, or enterprise"`
	MaxEmployees *int   `json:"maxEmployees,omitempty"`
	Version      *int   `json:"version,omitempty"`
}

type UpdateOrgPlanInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateOrgPlanBody
}

type ResetAdminPasswordBody struct {
	CustomPassword *string `json:"customPassword,omitempty" doc:"Optional custom password (min 8 chars); omit to generate crypto/rand temporary password"`
}

type ResetAdminPasswordInput struct {
	ID   string `path:"id" format:"uuid"`
	Body ResetAdminPasswordBody
}

type ResetAdminPasswordResultDto struct {
	AdminEmail        string              `json:"adminEmail"`
	AdminUser         ProvisionedAdminDto `json:"adminUser"`
	TemporaryPassword string              `json:"temporaryPassword"`
}

type ResetAdminPasswordOutput struct {
	Body httpx.Response[ResetAdminPasswordResultDto]
}

type defaultRoleTemplate struct {
	Name        string
	Code        string
	RankLevel   int
	Description string
	Permissions []string
}

func buildDefaultSystemRoles() []defaultRoleTemplate {
	allCodes := make([]string, 0, len(rbac.DefaultPermissions))
	for _, p := range rbac.DefaultPermissions {
		allCodes = append(allCodes, p.Code)
	}
	return []defaultRoleTemplate{
		{
			Name:        "Organization Administrator",
			Code:        "org_admin",
			RankLevel:   1,
			Description: "Full master administrative access across all organization modules and settings",
			Permissions: allCodes,
		},
		{
			Name:        "Board of Directors / Managing Director",
			Code:        "director",
			RankLevel:   2,
			Description: "Executive strategic governance, company-wide audit, and directives broadcasting",
			Permissions: []string{
				"employees:view", "employees:salary:view", "attendance:view", "leaves:view",
				"payroll:view", "claims:view", "roles:view", "announcements:view",
				"announcements:manage", "reports:view", "audit:view",
			},
		},
		{
			Name:        "Executive Suite (C-Level)",
			Code:        "c_level",
			RankLevel:   3,
			Description: "Executive operational leadership, cross-department management, and high-level approvals",
			Permissions: []string{
				"employees:view", "employees:manage", "employees:salary:view",
				"attendance:view", "attendance:approve", "shifts:manage",
				"leaves:view", "leaves:apply", "leaves:approve", "leaves:override",
				"payroll:view", "claims:view", "claims:submit", "claims:approve",
				"announcements:view", "announcements:manage", "reports:view", "audit:view",
			},
		},
		{
			Name:        "IT & Operations Administrator",
			Code:        "admin",
			RankLevel:   4,
			Description: "Technical platform management, shift scheduling, branch locations, and custom roles",
			Permissions: []string{
				"employees:view", "employees:manage", "attendance:view", "attendance:manage",
				"attendance:approve", "shifts:manage", "leaves:view", "roles:view",
				"roles:manage", "announcements:view", "announcements:manage", "reports:view", "audit:view",
			},
		},
		{
			Name:        "Human Resources Specialist",
			Code:        "hr",
			RankLevel:   5,
			Description: "Employee lifecycle, attendance regularization, leave administration, and internal announcements",
			Permissions: []string{
				"employees:view", "employees:manage", "employees:salary:view",
				"attendance:view", "attendance:manage", "attendance:approve", "shifts:manage",
				"leaves:view", "leaves:approve", "leaves:override", "leaves:records", "payroll:view", "payroll:process",
				"claims:view", "announcements:view", "announcements:manage", "reports:view", "audit:view",
			},
		},
		{
			Name:        "Finance & Payroll Specialist",
			Code:        "finance",
			RankLevel:   6,
			Description: "Monthly payroll generation, Myanmar SSB compliance, and expense reimbursement",
			Permissions: []string{
				"employees:view", "employees:salary:view", "attendance:view", "leaves:view",
				"payroll:view", "payroll:process", "claims:view", "claims:approve", "reports:view",
			},
		},
		{
			Name:        "Team Lead / Manager",
			Code:        "manager",
			RankLevel:   7,
			Description: "Direct line supervision, team leave approvals, attendance verification, and claim review",
			Permissions: []string{
				"employees:view", "attendance:punch", "attendance:view", "attendance:approve",
				"shifts:manage", "leaves:view", "leaves:apply", "leaves:approve", "payroll:view",
				"claims:view", "claims:submit", "claims:approve", "announcements:view", "reports:view", "audit:view",
			},
		},
		{
			Name:        "Standard Employee",
			Code:        "employee",
			RankLevel:   8,
			Description: "General staff member self-service: geofence punch, leave application, expense claims, payslip access",
			// Note: 'attendance:manage' intentionally excluded in Go v1.1.0 to prevent administrative override escalation
			Permissions: []string{
				"attendance:punch", "attendance:view", "leaves:apply", "leaves:view",
				"payroll:view", "claims:submit", "claims:view", "announcements:view",
			},
		},
	}
}

type Service struct {
	pool  *pgxpool.Pool
	guard *middleware.Guard
}

func NewService(pool *pgxpool.Pool, guard *middleware.Guard) *Service {
	return &Service{pool: pool, guard: guard}
}

func (s *Service) GetMetrics(ctx context.Context) (*PlatformMetricsDto, error) {
	var m PlatformMetricsDto
	err := s.pool.QueryRow(ctx, `
		SELECT
			(SELECT COUNT(*)::int FROM organizations) AS total_orgs,
			(SELECT COUNT(*)::int FROM organizations WHERE status = 'active') AS active_orgs,
			(SELECT COUNT(*)::int FROM organizations WHERE status = 'suspended') AS suspended_orgs,
			(SELECT COUNT(*)::int FROM users) AS total_users,
			(SELECT COUNT(*)::int FROM users WHERE active = true) AS active_users`).Scan(
		&m.TotalOrganizations, &m.ActiveOrganizations, &m.SuspendedOrganizations,
		&m.TotalUsers, &m.ActiveUsers,
	)
	if err != nil {
		return nil, fmt.Errorf("querying platform metrics: %w", err)
	}
	return &m, nil
}

func (s *Service) ListOrganizations(ctx context.Context, in *ListOrgsInput) (*httpx.PageResponse[PlatformOrgDto], error) {
	args := make([]any, 0, 4)
	where := []string{"1 = 1"}

	if st := strings.ToLower(strings.TrimSpace(in.Status)); st != "" && st != "all" {
		if !slices.Contains([]string{"active", "suspended", "trial"}, st) {
			return nil, httpx.ValidationError("status must be active, suspended, or trial")
		}
		args = append(args, st)
		where = append(where, fmt.Sprintf("o.status = $%d", len(args)))
	}
	if search := strings.ToLower(strings.TrimSpace(in.Search)); search != "" {
		args = append(args, "%"+search+"%")
		idx := len(args)
		where = append(where, fmt.Sprintf("(LOWER(o.name) LIKE $%d OR LOWER(o.code) LIKE $%d)", idx, idx))
	}

	whereSQL := strings.Join(where, " AND ")
	var total int
	if err := s.pool.QueryRow(ctx, fmt.Sprintf(`SELECT COUNT(*)::int FROM organizations o WHERE %s`, whereSQL), args...).Scan(&total); err != nil {
		return nil, fmt.Errorf("counting organizations: %w", err)
	}

	limit := in.Limit
	if limit <= 0 {
		limit = 10
	}
	limit = min(50, limit)
	offset := max(0, in.Offset)
	args = append(args, limit, offset)

	rows, err := s.pool.Query(ctx, fmt.Sprintf(`
		SELECT
			o.id::text,
			o.name,
			o.code,
			o.currency,
			o.status,
			o.plan,
			o.max_employees,
			o.tax_id,
			o.phone,
			o.address,
			o.version,
			(SELECT COUNT(*)::int FROM users u WHERE u.org_id = o.id) AS user_count,
			adm.name AS admin_name,
			adm.email AS admin_email,
			o.created_at,
			o.updated_at
		FROM organizations o
		LEFT JOIN LATERAL (
			SELECT u.name, u.email
			FROM users u
			WHERE u.org_id = o.id AND (u.is_org_admin = true OR u.role = 'admin')
			ORDER BY u.is_org_admin DESC, u.created_at ASC
			LIMIT 1
		) adm ON true
		WHERE %s
		ORDER BY o.created_at DESC
		LIMIT $%d OFFSET $%d`, whereSQL, len(args)-1, len(args)), args...)
	if err != nil {
		return nil, fmt.Errorf("querying organizations: %w", err)
	}
	defer rows.Close()

	items := make([]PlatformOrgDto, 0, min(limit, max(0, total-offset)))
	for rows.Next() {
		var item PlatformOrgDto
		var createdAt, updatedAt time.Time
		if err := rows.Scan(
			&item.ID, &item.Name, &item.Code, &item.Currency, &item.Status, &item.Plan,
			&item.MaxEmployees, &item.TaxID, &item.Phone, &item.Address, &item.Version,
			&item.UserCount, &item.AdminName, &item.AdminEmail, &createdAt, &updatedAt,
		); err != nil {
			return nil, fmt.Errorf("scanning organization: %w", err)
		}
		item.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		item.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterating organizations: %w", err)
	}

	return &httpx.PageResponse[PlatformOrgDto]{
		Data: items,
		Meta: httpx.PageMeta{
			Total:   total,
			Limit:   limit,
			Offset:  offset,
			HasMore: offset+len(items) < total,
		},
	}, nil
}

func (s *Service) ProvisionOrganization(ctx context.Context, caller *middleware.CallerIdentity, body *ProvisionOrgBody) (*ProvisionOrgResultDto, error) {
	orgName := strings.TrimSpace(body.OrgName)
	orgCode := strings.ToUpper(strings.TrimSpace(body.OrgCode))
	adminEmail := strings.ToLower(strings.TrimSpace(body.AdminEmail))
	adminName := strings.TrimSpace(body.AdminName)
	if adminName == "" {
		adminName = "Org Admin"
	}
	if orgName == "" || orgCode == "" || adminEmail == "" || len(body.AdminPassword) < 8 {
		return nil, httpx.ValidationError("orgName, orgCode, adminEmail, and adminPassword (min 8 chars) are required")
	}

	plan := strings.ToLower(strings.TrimSpace(body.Plan))
	if plan == "" {
		plan = "standard"
	}
	if !slices.Contains([]string{"starter", "standard", "enterprise"}, plan) {
		return nil, httpx.ValidationError("plan must be starter, standard, or enterprise")
	}
	maxEmployees := body.MaxEmployees
	if maxEmployees <= 0 {
		switch plan {
		case "starter":
			maxEmployees = 25
		case "enterprise":
			maxEmployees = 250
		default:
			maxEmployees = 50
		}
	}

	passHashBytes, err := bcrypt.GenerateFromPassword([]byte(body.AdminPassword), 10)
	if err != nil {
		return nil, fmt.Errorf("hashing admin password: %w", err)
	}

	officeName := orgName + " - Head Office"
	if body.OfficeName != nil && strings.TrimSpace(*body.OfficeName) != "" {
		officeName = strings.TrimSpace(*body.OfficeName)
	}
	officeLat := "16.8409000"
	if body.OfficeLat != nil && strings.TrimSpace(*body.OfficeLat) != "" {
		officeLat = strings.TrimSpace(*body.OfficeLat)
	}
	officeLng := "96.1735000"
	if body.OfficeLng != nil && strings.TrimSpace(*body.OfficeLng) != "" {
		officeLng = strings.TrimSpace(*body.OfficeLng)
	}
	officeRadius := body.OfficeRadius
	if officeRadius <= 0 {
		officeRadius = 300
	}
	officeAddr := "Yangon, Myanmar"
	if body.Address != nil && strings.TrimSpace(*body.Address) != "" {
		officeAddr = strings.TrimSpace(*body.Address)
	}

	var result ProvisionOrgResultDto
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var emailExists, codeExists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE LOWER(email) = $1)`, adminEmail).Scan(&emailExists); err != nil {
			return err
		}
		if emailExists {
			return httpx.Conflict("ADMIN_EMAIL_EXISTS", "An account with this admin email already exists")
		}
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM organizations WHERE code = $1)`, orgCode).Scan(&codeExists); err != nil {
			return err
		}
		if codeExists {
			return httpx.Conflict("ORG_CODE_EXISTS", "An organization with this code already exists")
		}

		// 1. Insert Organization
		var orgID uuid.UUID
		var createdAt, updatedAt time.Time
		err := tx.QueryRow(ctx, `
			INSERT INTO organizations (name, code, currency, status, plan, max_employees, tax_id, phone, address)
			VALUES ($1, $2, 'MMK', 'active', $3, $4, $5, $6, $7)
			RETURNING id, id::text, name, code, currency, status, plan, max_employees, tax_id, phone, address, version, created_at, updated_at`,
			orgName, orgCode, plan, maxEmployees, body.TaxID, body.Phone, body.Address,
		).Scan(
			&orgID,
			&result.Organization.ID, &result.Organization.Name, &result.Organization.Code,
			&result.Organization.Currency, &result.Organization.Status, &result.Organization.Plan,
			&result.Organization.MaxEmployees, &result.Organization.TaxID, &result.Organization.Phone,
			&result.Organization.Address, &result.Organization.Version, &createdAt, &updatedAt,
		)
		if err != nil {
			return fmt.Errorf("creating organization: %w", err)
		}
		result.Organization.UserCount = 1
		result.Organization.AdminName = &adminName
		result.Organization.AdminEmail = &adminEmail
		result.Organization.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		result.Organization.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)

		// 2. Insert HQ Office Location
		var hqBranchID uuid.UUID
		err = tx.QueryRow(ctx, `
			INSERT INTO office_locations (org_id, name, code, latitude, longitude, radius_meters, address, is_active)
			VALUES ($1, $2, $3, $4::numeric, $5::numeric, $6, $7, true)
			RETURNING id`,
			orgID, officeName, orgCode+"-HQ", officeLat, officeLng, officeRadius, officeAddr,
		).Scan(&hqBranchID)
		if err != nil {
			return fmt.Errorf("creating head office branch: %w", err)
		}

		// 3. Insert Default Departments
		var execDeptID uuid.UUID
		err = tx.QueryRow(ctx, `
			INSERT INTO departments (org_id, branch_id, name, code)
			VALUES ($1, $2, 'Executive Management', 'EXEC')
			RETURNING id`, orgID, hqBranchID).Scan(&execDeptID)
		if err != nil {
			return fmt.Errorf("creating executive department: %w", err)
		}
		for _, dept := range [][2]string{
			{"Human Resources", "HR"},
			{"Finance & Payroll", "FIN"},
			{"Operations", "OPS"},
		} {
			if _, err := tx.Exec(ctx, `
				INSERT INTO departments (org_id, branch_id, name, code)
				VALUES ($1, $2, $3, $4)`, orgID, hqBranchID, dept[0], dept[1]); err != nil {
				return fmt.Errorf("creating default department %s: %w", dept[1], err)
			}
		}

		// 4. Insert Default Shift
		if _, err := tx.Exec(ctx, `
			INSERT INTO shifts (org_id, name, start_time, end_time, grace_period_minutes, half_day_threshold_minutes, working_days, is_default, break_minutes)
			VALUES ($1, 'Standard Office Shift', '09:00:00'::time, '17:00:00'::time, 15, 120, ARRAY['mon','tue','wed','thu','fri'], true, 60)`,
			orgID); err != nil {
			return fmt.Errorf("creating default shift: %w", err)
		}

		// 5. Ensure Built-in Permissions & Seed 8 Default Tenant Roles
		for _, p := range rbac.DefaultPermissions {
			if _, err := tx.Exec(ctx, `
				INSERT INTO permissions (code, name, description, module)
				VALUES ($1, $2, $3, $4)
				ON CONFLICT (code) DO NOTHING`,
				p.Code, p.Name, p.Description, p.Module); err != nil {
				return fmt.Errorf("ensuring system permission %s: %w", p.Code, err)
			}
		}

		var orgAdminRoleID uuid.UUID
		for _, tmpl := range buildDefaultSystemRoles() {
			var roleID uuid.UUID
			err := tx.QueryRow(ctx, `
				INSERT INTO roles (org_id, name, description, rank_level, is_system_default)
				VALUES ($1, $2, $3, $4, true)
				RETURNING id`,
				orgID, tmpl.Name, tmpl.Description, tmpl.RankLevel).Scan(&roleID)
			if err != nil {
				return fmt.Errorf("seeding system role %s: %w", tmpl.Name, err)
			}
			if tmpl.Code == "org_admin" {
				orgAdminRoleID = roleID
			}
			if len(tmpl.Permissions) > 0 {
				if _, err := tx.Exec(ctx, `
					INSERT INTO role_permissions (role_id, permission_code)
					SELECT $1, UNNEST($2::text[])
					ON CONFLICT DO NOTHING`, roleID, tmpl.Permissions); err != nil {
					return fmt.Errorf("seeding permissions for role %s: %w", tmpl.Name, err)
				}
			}
		}

		// 6. Seed Default Leave Policies (Myanmar Labour Law defaults)
		for _, lp := range []struct {
			leaveType string
			days      float64
			medCert   int
		}{
			{"Casual", 6, 0},
			{"Earned", 10, 0},
			{"Medical", 30, 2},
			{"Unpaid", 30, 0},
		} {
			if _, err := tx.Exec(ctx, `
				INSERT INTO leave_policies (org_id, leave_type, annual_entitlement, allow_half_day, medical_cert_threshold_days, is_active)
				VALUES ($1, $2, $3, true, $4, true)
				ON CONFLICT (org_id, leave_type) DO NOTHING`,
				orgID, lp.leaveType, lp.days, lp.medCert); err != nil {
				return fmt.Errorf("seeding leave policy %s: %w", lp.leaveType, err)
			}
		}

		// 7. Create Tenant Org Admin User + user_roles binding
		var adminUserID uuid.UUID
		empCode := orgCode + "-0001"
		err = tx.QueryRow(ctx, `
			INSERT INTO users (
				org_id, is_org_admin, branch_id, employee_code, name, email, password_hash,
				phone, role, role_id, department_id, department_name, designation,
				employment_type, active, must_change_password, permissions
			) VALUES (
				$1, true, $2, $3, $4, $5, $6,
				$7, 'org_admin', $8, $9, 'Executive Management', 'Organization Administrator',
				'Permanent', true, false, ARRAY[]::text[]
			) RETURNING id, id::text, name, email, employee_code, must_change_password`,
			orgID, hqBranchID, empCode, adminName, adminEmail, string(passHashBytes),
			body.Phone, orgAdminRoleID, execDeptID,
		).Scan(
			&adminUserID,
			&result.AdminUser.ID, &result.AdminUser.Name, &result.AdminUser.Email,
			&result.AdminUser.EmployeeCode, &result.AdminUser.MustChangePassword,
		)
		if err != nil {
			return fmt.Errorf("creating organization administrator: %w", err)
		}

		if _, err := tx.Exec(ctx, `
			INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
			adminUserID, orgAdminRoleID); err != nil {
			return fmt.Errorf("binding org admin role: %w", err)
		}

		// 8. Record Platform Governance Audit Log
		metaJSON, _ := json.Marshal(map[string]any{
			"orgCode":      orgCode,
			"plan":         plan,
			"maxEmployees": maxEmployees,
			"adminEmail":   adminEmail,
		})
		if _, err := tx.Exec(ctx, `
			INSERT INTO activity_logs (
				org_id, actor_id, actor_email, actor_role, source, sensitivity,
				module, action, resource_type, resource_id, metadata
			) VALUES (
				$1, $2, $3, 'superadmin', 'api_call', 'sensitive',
				'platform', 'tenant_provisioned', 'organization', $4, $5::jsonb
			)`, orgID, caller.UserID, caller.Email, orgID.String(), string(metaJSON)); err != nil {
			return fmt.Errorf("recording tenant provisioned audit log: %w", err)
		}

		return nil
	})
	if err != nil {
		return nil, err
	}

	return &result, nil
}

func (s *Service) UpdateStatus(ctx context.Context, caller *middleware.CallerIdentity, orgID uuid.UUID, body *UpdateOrgStatusBody) (*PlatformOrgDto, error) {
	status := strings.ToLower(strings.TrimSpace(body.Status))
	if !slices.Contains([]string{"active", "suspended", "trial"}, status) {
		return nil, httpx.ValidationError("status must be active, suspended, or trial")
	}

	var updated PlatformOrgDto
	err := database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var currentVersion int
		err := tx.QueryRow(ctx, `SELECT version FROM organizations WHERE id = $1 FOR UPDATE`, orgID).Scan(&currentVersion)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return httpx.NotFound("Organization not found")
			}
			return err
		}
		if body.Version != nil && *body.Version != currentVersion {
			return httpx.Conflict("VERSION_CONFLICT", fmt.Sprintf("Organization has been modified (current version %d); refresh and retry", currentVersion))
		}

		var createdAt, updatedAt time.Time
		err = tx.QueryRow(ctx, `
			UPDATE organizations o
			SET status = $2, version = o.version + 1, updated_at = NOW()
			WHERE o.id = $1
			RETURNING
				o.id::text, o.name, o.code, o.currency, o.status, o.plan, o.max_employees,
				o.tax_id, o.phone, o.address, o.version,
				(SELECT COUNT(*)::int FROM users u WHERE u.org_id = o.id),
				o.created_at, o.updated_at`,
			orgID, status,
		).Scan(
			&updated.ID, &updated.Name, &updated.Code, &updated.Currency, &updated.Status,
			&updated.Plan, &updated.MaxEmployees, &updated.TaxID, &updated.Phone, &updated.Address,
			&updated.Version, &updated.UserCount, &createdAt, &updatedAt,
		)
		if err != nil {
			return fmt.Errorf("updating organization status: %w", err)
		}
		updated.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		updated.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)

		if status == "suspended" {
			if _, err := tx.Exec(ctx, `
				DELETE FROM refresh_tokens
				WHERE user_id IN (SELECT id FROM users WHERE org_id = $1)`, orgID); err != nil {
				return fmt.Errorf("revoking suspended org refresh tokens: %w", err)
			}
		}

		metaJSON, _ := json.Marshal(map[string]any{"status": status, "version": updated.Version})
		if _, err := tx.Exec(ctx, `
			INSERT INTO activity_logs (
				org_id, actor_id, actor_email, actor_role, source, sensitivity,
				module, action, resource_type, resource_id, metadata
			) VALUES ($1, $2, $3, 'superadmin', 'api_call', 'sensitive', 'platform', 'tenant_status_changed', 'organization', $4, $5::jsonb)`,
			orgID, caller.UserID, caller.Email, orgID.String(), string(metaJSON)); err != nil {
			return fmt.Errorf("recording tenant status audit log: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if status == "suspended" && s.guard != nil {
		s.guard.InvalidateUserPermissions(ctx, "")
	}
	return &updated, nil
}

func (s *Service) UpdatePlan(ctx context.Context, caller *middleware.CallerIdentity, orgID uuid.UUID, body *UpdateOrgPlanBody) (*PlatformOrgDto, error) {
	plan := strings.ToLower(strings.TrimSpace(body.Plan))
	if !slices.Contains([]string{"starter", "standard", "enterprise"}, plan) {
		return nil, httpx.ValidationError("plan must be starter, standard, or enterprise")
	}

	seats := 50
	switch plan {
	case "starter":
		seats = 25
	case "enterprise":
		seats = 250
	}
	if body.MaxEmployees != nil && *body.MaxEmployees > 0 {
		seats = *body.MaxEmployees
	}

	var updated PlatformOrgDto
	err := database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var currentVersion int
		err := tx.QueryRow(ctx, `SELECT version FROM organizations WHERE id = $1 FOR UPDATE`, orgID).Scan(&currentVersion)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return httpx.NotFound("Organization not found")
			}
			return err
		}
		if body.Version != nil && *body.Version != currentVersion {
			return httpx.Conflict("VERSION_CONFLICT", fmt.Sprintf("Organization has been modified (current version %d); refresh and retry", currentVersion))
		}

		var createdAt, updatedAt time.Time
		err = tx.QueryRow(ctx, `
			UPDATE organizations o
			SET plan = $2, max_employees = $3, version = o.version + 1, updated_at = NOW()
			WHERE o.id = $1
			RETURNING
				o.id::text, o.name, o.code, o.currency, o.status, o.plan, o.max_employees,
				o.tax_id, o.phone, o.address, o.version,
				(SELECT COUNT(*)::int FROM users u WHERE u.org_id = o.id),
				o.created_at, o.updated_at`,
			orgID, plan, seats,
		).Scan(
			&updated.ID, &updated.Name, &updated.Code, &updated.Currency, &updated.Status,
			&updated.Plan, &updated.MaxEmployees, &updated.TaxID, &updated.Phone, &updated.Address,
			&updated.Version, &updated.UserCount, &createdAt, &updatedAt,
		)
		if err != nil {
			return fmt.Errorf("updating organization plan: %w", err)
		}
		updated.CreatedAt = createdAt.UTC().Format(time.RFC3339)
		updated.UpdatedAt = updatedAt.UTC().Format(time.RFC3339)

		metaJSON, _ := json.Marshal(map[string]any{"plan": plan, "maxEmployees": seats})
		if _, err := tx.Exec(ctx, `
			INSERT INTO activity_logs (
				org_id, actor_id, actor_email, actor_role, source, sensitivity,
				module, action, resource_type, resource_id, metadata
			) VALUES ($1, $2, $3, 'superadmin', 'api_call', 'sensitive', 'platform', 'tenant_plan_changed', 'organization', $4, $5::jsonb)`,
			orgID, caller.UserID, caller.Email, orgID.String(), string(metaJSON)); err != nil {
			return fmt.Errorf("recording tenant plan audit log: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &updated, nil
}

func (s *Service) ResetAdminPassword(ctx context.Context, caller *middleware.CallerIdentity, orgID uuid.UUID, body *ResetAdminPasswordBody) (*ResetAdminPasswordResultDto, error) {
	tempPassword := ""
	if body.CustomPassword != nil && strings.TrimSpace(*body.CustomPassword) != "" {
		if len(*body.CustomPassword) < 8 {
			return nil, httpx.ValidationError("customPassword must be at least 8 characters")
		}
		tempPassword = *body.CustomPassword
	} else {
		var rnd [5]byte
		if _, err := rand.Read(rnd[:]); err != nil {
			return nil, fmt.Errorf("generating secure temporary password: %w", err)
		}
		tempPassword = "WORKHUB-" + strings.ToUpper(hex.EncodeToString(rnd[:])) + "!"
	}

	hashBytes, err := bcrypt.GenerateFromPassword([]byte(tempPassword), 10)
	if err != nil {
		return nil, fmt.Errorf("hashing temporary password: %w", err)
	}

	var res ResetAdminPasswordResultDto
	err = database.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var adminUUID uuid.UUID
		err := tx.QueryRow(ctx, `
			SELECT id, id::text, name, email, employee_code
			FROM users
			WHERE org_id = $1 AND (is_org_admin = true OR role = 'admin')
			ORDER BY is_org_admin DESC, created_at ASC
			LIMIT 1
			FOR UPDATE`, orgID).Scan(
			&adminUUID, &res.AdminUser.ID, &res.AdminUser.Name, &res.AdminUser.Email, &res.AdminUser.EmployeeCode,
		)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return httpx.NotFound("No primary organization administrator found for this tenant")
			}
			return err
		}

		res.AdminUser.MustChangePassword = true
		res.AdminEmail = res.AdminUser.Email
		res.TemporaryPassword = tempPassword

		if _, err := tx.Exec(ctx, `
			UPDATE users
			SET password_hash = $2, must_change_password = true, temp_password = $3, updated_at = NOW()
			WHERE id = $1`, adminUUID, string(hashBytes), tempPassword); err != nil {
			return fmt.Errorf("updating admin password: %w", err)
		}

		if _, err := tx.Exec(ctx, `DELETE FROM refresh_tokens WHERE user_id = $1`, adminUUID); err != nil {
			return fmt.Errorf("revoking admin refresh tokens: %w", err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO activity_logs (
				org_id, actor_id, actor_email, actor_role, source, sensitivity,
				module, action, resource_type, resource_id
			) VALUES ($1, $2, $3, 'superadmin', 'api_call', 'sensitive', 'platform', 'tenant_admin_password_reset', 'user', $4)`,
			orgID, caller.UserID, caller.Email, adminUUID.String()); err != nil {
			return fmt.Errorf("recording admin password reset audit log: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &res, nil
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
	superOnly := []string{"superadmin"}

	huma.Register(api, huma.Operation{
		OperationID: "getPlatformMetrics",
		Method:      http.MethodGet,
		Path:        "/api/v1/platform/metrics",
		Summary:     "Platform-wide multi-tenant organization and user counts (superadmin only)",
		Tags:        []string{"Platform"},
		Security:    sec,
	}, func(ctx context.Context, _ *GetMetricsInput) (*GetMetricsOutput, error) {
		if _, err := h.guard.Authorize(ctx, superOnly, nil); err != nil {
			return nil, err
		}
		res, err := h.svc.GetMetrics(ctx)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &GetMetricsOutput{Body: httpx.Response[PlatformMetricsDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "listPlatformOrganizations",
		Method:      http.MethodGet,
		Path:        "/api/v1/platform/organizations",
		Summary:     "List all provisioned tenant organizations with seat utilization and primary admin (superadmin only)",
		Tags:        []string{"Platform"},
		Security:    sec,
	}, func(ctx context.Context, input *ListOrgsInput) (*ListOrgsOutput, error) {
		if _, err := h.guard.Authorize(ctx, superOnly, nil); err != nil {
			return nil, err
		}
		res, err := h.svc.ListOrganizations(ctx, input)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ListOrgsOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "provisionOrganization",
		Method:        http.MethodPost,
		Path:          "/api/v1/platform/organizations",
		Summary:       "Atomically provision a new tenant organization, HQ branch, default shifts, 8 RBAC roles, and Org Admin",
		Tags:          []string{"Platform"},
		Security:      sec,
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, input *ProvisionOrgInput) (*ProvisionOrgOutput, error) {
		caller, err := h.guard.Authorize(ctx, superOnly, nil)
		if err != nil {
			return nil, err
		}
		res, err := h.svc.ProvisionOrganization(ctx, caller, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ProvisionOrgOutput{Body: httpx.Response[ProvisionOrgResultDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateOrganizationStatus",
		Method:      http.MethodPatch,
		Path:        "/api/v1/platform/organizations/{id}/status",
		Summary:     "Suspend, reactivate, or switch a tenant organization to trial with OCC and token revocation",
		Tags:        []string{"Platform"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateOrgStatusInput) (*SingleOrgOutput, error) {
		caller, err := h.guard.Authorize(ctx, superOnly, nil)
		if err != nil {
			return nil, err
		}
		orgUUID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid organization UUID")
		}
		res, err := h.svc.UpdateStatus(ctx, caller, orgUUID, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &SingleOrgOutput{Body: httpx.Response[PlatformOrgDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "updateOrganizationPlan",
		Method:      http.MethodPatch,
		Path:        "/api/v1/platform/organizations/{id}/plan",
		Summary:     "Update tenant subscription plan tier and maximum employee seat quota with OCC",
		Tags:        []string{"Platform"},
		Security:    sec,
	}, func(ctx context.Context, input *UpdateOrgPlanInput) (*SingleOrgOutput, error) {
		caller, err := h.guard.Authorize(ctx, superOnly, nil)
		if err != nil {
			return nil, err
		}
		orgUUID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid organization UUID")
		}
		res, err := h.svc.UpdatePlan(ctx, caller, orgUUID, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &SingleOrgOutput{Body: httpx.Response[PlatformOrgDto]{Data: *res}}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resetOrganizationAdminPassword",
		Method:      http.MethodPost,
		Path:        "/api/v1/platform/organizations/{id}/reset-admin-password",
		Summary:     "Emergency tenant Org Admin password reset with session revocation (superadmin only)",
		Tags:        []string{"Platform"},
		Security:    sec,
	}, func(ctx context.Context, input *ResetAdminPasswordInput) (*ResetAdminPasswordOutput, error) {
		caller, err := h.guard.Authorize(ctx, superOnly, nil)
		if err != nil {
			return nil, err
		}
		orgUUID, err := uuid.Parse(input.ID)
		if err != nil {
			return nil, httpx.ValidationError("Invalid organization UUID")
		}
		res, err := h.svc.ResetAdminPassword(ctx, caller, orgUUID, &input.Body)
		if err != nil {
			return nil, httpx.Classify(err)
		}
		return &ResetAdminPasswordOutput{Body: httpx.Response[ResetAdminPasswordResultDto]{Data: *res}}, nil
	})
}
