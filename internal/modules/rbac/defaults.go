package rbac

type DefaultPermissionDef struct {
	Code        string
	Name        string
	Description string
	Module      string
}

var DefaultPermissions = []DefaultPermissionDef{
	{"employees:view", "View Employees", "View employee profiles and organizational directory", "employees"},
	{"employees:manage", "Manage Employees", "Create and update employee profile details", "employees"},
	{"employees:suspend", "Suspend / Reactivate Employees", "Suspend active employee accounts and reactivate suspended accounts", "employees"},
	{"employees:delete", "Delete Employees", "Permanently remove employee accounts from the organization", "employees"},
	{"employees:reset_password", "Reset Employee Passwords", "Reset employee account passwords to temporary default and require change on next login", "employees"},
	{"employees:salary:view", "View Salary & Compensation", "Access sensitive base salary, allowances, and bank information", "employees"},

	{"attendance:view", "View Attendance", "View daily logs, shift assignments, and branch locations", "attendance"},
	{"attendance:punch", "Clock In/Out", "Record daily punches via geofenced mobile app or kiosk", "attendance"},
	{"attendance:manage", "Manage Attendance Records", "Execute administrative manual attendance overrides and proxy punches", "attendance"},
	{"attendance:approve", "Approve Attendance", "Review and approve subordinate regularization and outsite requests", "attendance"},
	{"shifts:manage", "Manage Shifts & Coverage", "Configure department shifts and office verification rules", "attendance"},

	{"leaves:view", "View Leaves", "View personal and team leave quotas and histories", "leaves"},
	{"leaves:apply", "Apply Leave", "Submit leave applications and upload supporting documents", "leaves"},
	{"leaves:approve", "Approve Leaves", "Review, approve, or reject team leave applications", "leaves"},
	{"leaves:override", "HR Leave Override", "Execute company-wide leave verification and emergency overrides", "leaves"},
	{"leaves:records", "View Leave Records", "View organization-wide monthly employee leave records and remaining leave quotas", "leaves"},

	{"payroll:view", "View Payslips", "View personal payslips and tax deduction summaries", "payroll"},
	{"payroll:process", "Execute Pay Run", "Generate monthly pay runs, bonuses, and SSB compliance", "payroll"},

	{"claims:view", "View Claims", "View expense reimbursement submissions and receipts", "claims"},
	{"claims:submit", "Submit Claim", "File expense receipts for company reimbursement", "claims"},
	{"claims:approve", "Approve Claims", "Review and approve employee expense claims", "claims"},

	{"roles:view", "View Roles", "View company security roles and permission matrix", "roles"},
	{"roles:manage", "Manage Roles", "Create, edit, assign, and delete custom security roles", "roles"},

	{"announcements:view", "View Announcements", "Read published directives and acknowledgment notices", "announcements"},
	{"announcements:manage", "Publish Announcements", "Compose and broadcast organizational directives", "announcements"},

	{"reports:view", "View Reports & Analytics", "Access workforce analytics, leave utilization, and payroll summaries", "reports"},
	{"audit:view", "View Audit Logs", "Inspect immutable approval and operational compliance audit trails", "audit"},
	{"notifications:send", "Send Push Notifications", "Compose and broadcast push notifications to employees and coworkers", "notifications"},
}

type ModuleAccessRuleDef struct {
	ModuleKey           string
	Mode                string
	RequiredPermissions []string
	MatchMode           string
	FallbackRoles       []string
}

var DefaultModuleAccessRules = []ModuleAccessRuleDef{
	{"platformOrgs", "platform", []string{}, "any", []string{"superadmin"}},
	{"dashboard", "baseline", []string{}, "any", []string{"manager", "hr", "payroll", "admin", "director", "c_level"}},
	{"myRequests", "baseline", []string{}, "any", []string{"manager", "hr", "payroll", "admin", "director", "c_level"}},
	{"organization", "baseline", []string{}, "any", []string{"manager", "hr", "payroll", "admin", "director", "c_level"}},
	{"policies", "baseline", []string{}, "any", []string{"manager", "hr", "payroll", "admin", "director", "c_level"}},
	{"settings", "gated", []string{"roles:manage", "shifts:manage", "employees:manage"}, "any", []string{}},
	{"users", "gated", []string{"employees:view", "employees:manage"}, "any", []string{"manager", "hr", "payroll", "admin", "director", "c_level"}},
	{"onboarding", "gated", []string{"employees:manage"}, "any", []string{"hr", "admin", "c_level"}},
	{"approvals", "gated", []string{"leaves:approve", "attendance:approve", "claims:approve", "leaves:override"}, "any", []string{"manager", "hr", "admin", "c_level"}},
	{"leaveRecords", "gated", []string{"leaves:records"}, "any", []string{}},
	{"hrQueue", "gated", []string{"leaves:override", "employees:manage"}, "any", []string{"hr", "admin"}},
	{"substitutes", "gated", []string{"shifts:manage", "attendance:approve", "leaves:approve"}, "any", []string{"manager", "hr", "admin", "c_level"}},
	{"claims", "gated", []string{"claims:view", "claims:submit", "claims:approve"}, "any", []string{"manager", "hr", "payroll", "admin", "director", "c_level"}},
	{"payroll", "gated", []string{"payroll:view", "payroll:process", "employees:salary:view"}, "any", []string{"hr", "payroll", "admin", "director", "c_level"}},
	{"payrollQueue", "gated", []string{"payroll:process"}, "any", []string{"payroll", "admin"}},
	{"reports", "gated", []string{"reports:view", "leaves:approve", "claims:approve", "payroll:process"}, "any", []string{"manager", "hr", "payroll", "admin", "director", "c_level"}},
	{"alerts", "gated", []string{"announcements:view", "announcements:manage", "notifications:send"}, "any", []string{"manager", "hr", "admin", "director", "c_level"}},
	{"audit", "gated", []string{"audit:view"}, "any", []string{"superadmin", "admin", "c_level"}},
	{"roles", "gated", []string{"roles:view", "roles:manage"}, "any", []string{"admin"}},
}

func IsBuiltInPermission(code string) bool {
	for _, p := range DefaultPermissions {
		if p.Code == code {
			return true
		}
	}
	return false
}

func FindDefaultAccessRule(moduleKey string) (ModuleAccessRuleDef, bool) {
	for _, r := range DefaultModuleAccessRules {
		if r.ModuleKey == moduleKey {
			return r, true
		}
	}
	return ModuleAccessRuleDef{}, false
}
