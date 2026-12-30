package employees

import (
	"time"

	"github.com/HHlaingSwan/core_hr/internal/modules/auth"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

type RoleRefDto struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// --- 1. Admin Paginated Summary List (GET /api/v1/employees) ---

type EmployeeSummaryDto struct {
	ID               string       `json:"id"`
	EmployeeCode     string       `json:"employeeCode"`
	Name             string       `json:"name"`
	Email            string       `json:"email"`
	Phone            *string      `json:"phone,omitempty"`
	AvatarURL        *string      `json:"avatarUrl,omitempty"`
	Role             string       `json:"role"`
	RoleID           *string      `json:"roleId,omitempty"`
	RoleIDs          []string     `json:"roleIds"`
	Roles            []RoleRefDto `json:"roles"`
	IsOrgAdmin       bool         `json:"isOrgAdmin"`
	DepartmentID     *string      `json:"departmentId,omitempty"`
	DepartmentName   *string      `json:"departmentName,omitempty"`
	BranchID         *string      `json:"branchId,omitempty"`
	BranchName       *string      `json:"branchName,omitempty"`
	Designation      *string      `json:"designation,omitempty"`
	OrgRank          *int32       `json:"orgRank"`
	RankLevel        *int32       `json:"rankLevel"`
	ManagerID        *string      `json:"managerId,omitempty"`
	ManagerName      *string      `json:"managerName,omitempty"`
	EmploymentType   *string      `json:"employmentType,omitempty"`
	EmploymentStatus string       `json:"employmentStatus"`
	StartDate        *string      `json:"startDate,omitempty"`
	Active           bool         `json:"active"`
	Version          int32        `json:"version"`
	CreatedAt        time.Time    `json:"createdAt"`
}

type ListEmployeesInput struct {
	Search       string `query:"search" maxLength:"120" doc:"Case-insensitive search by name, email, code, or designation"`
	DepartmentID string `query:"departmentId" doc:"Filter by department UUID"`
	BranchID     string `query:"branchId" doc:"Filter by branch UUID"`
	Role         string `query:"role" maxLength:"40" doc:"Filter by base role code"`
	Active       string `query:"active" enum:",true,false" doc:"Optional active status filter"`
	Limit        int    `query:"limit" default:"20" minimum:"1" maximum:"100"`
	Offset       int    `query:"offset" default:"0" minimum:"0"`
}

type ListEmployeesOutput struct {
	Body httpx.PageResponse[EmployeeSummaryDto]
}

// --- 2. Peer Directory (GET /api/v1/employees/directory) ---

type DirectoryAttendancePresenceDto struct {
	Status         string  `json:"status"`
	ApprovalStatus string  `json:"approvalStatus"`
	ClockInTime    *string `json:"clockInTime"`
	ClockOutTime   *string `json:"clockOutTime"`
}

type DirectoryLeavePresenceDto struct {
	LeaveType string `json:"leaveType"`
	EndDate   string `json:"endDate"`
}

type DirectoryTodayPresenceDto struct {
	Attendance    *DirectoryAttendancePresenceDto `json:"attendance"`
	ApprovedLeave *DirectoryLeavePresenceDto      `json:"approvedLeave"`
}

type EmployeeDirectoryCardDto struct {
	ID             string                     `json:"id"`
	EmployeeCode   string                     `json:"employeeCode"`
	Name           string                     `json:"name"`
	Email          string                     `json:"email"`
	Phone          *string                    `json:"phone,omitempty"`
	AvatarURL      *string                    `json:"avatarUrl,omitempty"`
	Role           string                     `json:"role"`
	OrgRank        *int32                     `json:"orgRank"`
	RankLevel      *int32                     `json:"rankLevel"`
	DepartmentID   *string                    `json:"departmentId,omitempty"`
	DepartmentName *string                    `json:"departmentName,omitempty"`
	BranchID       *string                    `json:"branchId,omitempty"`
	BranchName     *string                    `json:"branchName,omitempty"`
	Designation    *string                    `json:"designation,omitempty"`
	ManagerID      *string                    `json:"managerId,omitempty"`
	ManagerName    *string                    `json:"managerName,omitempty"`
	Active         bool                       `json:"active"`
	TodayPresence  *DirectoryTodayPresenceDto `json:"todayPresence,omitempty"`
}

type ListDirectoryInput struct {
	Search       string `query:"search" maxLength:"120"`
	DepartmentID string `query:"departmentId"`
	BranchID     string `query:"branchId"`
	Role         string `query:"role" maxLength:"40"`
	Limit        int    `query:"limit" default:"30" minimum:"1" maximum:"100"`
	Offset       int    `query:"offset" default:"0" minimum:"0"`
}

type ListDirectoryOutput struct {
	Body httpx.PageResponse[EmployeeDirectoryCardDto]
}

// --- 3. Core Employee Detail (GET /api/v1/employees/{id}) ---

type EmployeeDetailDto struct {
	ID                           string       `json:"id"`
	EmployeeCode                 string       `json:"employeeCode"`
	Name                         string       `json:"name"`
	Email                        string       `json:"email"`
	Phone                        *string      `json:"phone,omitempty"`
	AvatarURL                    *string      `json:"avatarUrl,omitempty"`
	Role                         string       `json:"role"`
	RoleID                       *string      `json:"roleId,omitempty"`
	RoleIDs                      []string     `json:"roleIds"`
	Roles                        []RoleRefDto `json:"roles"`
	Permissions                  []string     `json:"permissions"`
	IsOrgAdmin                   bool         `json:"isOrgAdmin"`
	DepartmentID                 *string      `json:"departmentId,omitempty"`
	DepartmentName               *string      `json:"departmentName,omitempty"`
	BranchID                     *string      `json:"branchId,omitempty"`
	BranchName                   *string      `json:"branchName,omitempty"`
	Designation                  *string      `json:"designation,omitempty"`
	OrgRank                      *int32       `json:"orgRank"`
	RankLevel                    *int32       `json:"rankLevel"`
	ManagerID                    *string      `json:"managerId,omitempty"`
	ManagerName                  *string      `json:"managerName,omitempty"`
	EmploymentType               *string      `json:"employmentType,omitempty"`
	EmploymentStatus             string       `json:"employmentStatus"`
	StartDate                    *string      `json:"startDate,omitempty"`
	ProbationEndDate             *string      `json:"probationEndDate,omitempty"`
	DateOfBirth                  *string      `json:"dateOfBirth,omitempty"`
	Gender                       *string      `json:"gender,omitempty"`
	MaritalStatus                *string      `json:"maritalStatus,omitempty"`
	PersonalEmail                *string      `json:"personalEmail,omitempty"`
	CurrentAddress               *string      `json:"currentAddress,omitempty"`
	EmergencyContactName         *string      `json:"emergencyContactName,omitempty"`
	EmergencyContactRelationship *string      `json:"emergencyContactRelationship,omitempty"`
	EmergencyContactPhone        *string      `json:"emergencyContactPhone,omitempty"`
	NRCNumber                    *string      `json:"nrcNumber,omitempty"`
	SSBNumber                    *string      `json:"ssbNumber,omitempty"`
	Active                       bool         `json:"active"`
	MustChangePassword           bool         `json:"mustChangePassword"`
	Version                      int32        `json:"version"`
	CreatedAt                    time.Time    `json:"createdAt"`
}

type GetEmployeeInput struct {
	ID string `path:"id" format:"uuid"`
}

type GetEmployeeOutput struct {
	Body httpx.Response[EmployeeDetailDto]
}

// --- 4. Provision Employee (POST /api/v1/employees) ---

type CreateEmployeeBody struct {
	Name                         string                   `json:"name" minLength:"1" maxLength:"120"`
	Email                        string                   `json:"email" format:"email" maxLength:"160"`
	EmployeeCode                 string                   `json:"employeeCode" minLength:"1" maxLength:"40"`
	InitialPassword              *string                  `json:"initialPassword,omitempty" minLength:"8" maxLength:"128"`
	Role                         string                   `json:"role,omitempty" default:"employee"`
	RoleID                       *string                  `json:"roleId,omitempty" format:"uuid"`
	RoleIDs                      []string                 `json:"roleIds,omitempty"`
	DepartmentID                 string                   `json:"departmentId" format:"uuid"`
	BranchID                     string                   `json:"branchId" format:"uuid"`
	ShiftID                      string                   `json:"shiftId" format:"uuid"`
	Designation                  *string                  `json:"designation,omitempty" maxLength:"120"`
	OrgRank                      *int32                   `json:"orgRank,omitempty" minimum:"1" maximum:"999"`
	ManagerID                    *string                  `json:"managerId,omitempty"`
	EmploymentType               string                   `json:"employmentType,omitempty" default:"Full-time"`
	EmploymentStatus             string                   `json:"employmentStatus,omitempty" default:"active"`
	StartDate                    *string                  `json:"startDate,omitempty"`
	ProbationEndDate             *string                  `json:"probationEndDate,omitempty"`
	DateOfBirth                  *string                  `json:"dateOfBirth,omitempty"`
	Gender                       *string                  `json:"gender,omitempty"`
	MaritalStatus                *string                  `json:"maritalStatus,omitempty"`
	PersonalEmail                *string                  `json:"personalEmail,omitempty"`
	CurrentAddress               *string                  `json:"currentAddress,omitempty"`
	EmergencyContactName         *string                  `json:"emergencyContactName,omitempty"`
	EmergencyContactRelationship *string                  `json:"emergencyContactRelationship,omitempty"`
	EmergencyContactPhone        *string                  `json:"emergencyContactPhone,omitempty"`
	NRCNumber                    *string                  `json:"nrcNumber,omitempty"`
	SSBNumber                    *string                  `json:"ssbNumber,omitempty"`
	Phone                        *string                  `json:"phone,omitempty"`
	AvatarURL                    *string                  `json:"avatarUrl,omitempty"`
	BankName                     *string                  `json:"bankName,omitempty"`
	BankAccountHolderName        *string                  `json:"bankAccountHolderName,omitempty"`
	BankAccountNumber            *string                  `json:"bankAccountNumber,omitempty"`
	BaseSalary                   *float64                 `json:"baseSalary,omitempty" minimum:"0"`
	Allowances                   *float64                 `json:"allowances,omitempty" minimum:"0"`
	AllowanceBreakdown           *auth.AllowanceBreakdown `json:"allowanceBreakdown,omitempty"`
}

type CreateEmployeeInput struct {
	Body CreateEmployeeBody
}

type ProvisionedEmployeeResult struct {
	Employee          EmployeeDetailDto `json:"employee"`
	TemporaryPassword string            `json:"temporaryPassword"`
}

type CreateEmployeeOutput struct {
	Body httpx.Response[ProvisionedEmployeeResult]
}

// --- 5. Update Core Profile (PATCH /api/v1/employees/{id}) ---

type UpdateEmployeeProfileBody struct {
	Name                         *string `json:"name,omitempty" minLength:"1" maxLength:"120"`
	Email                        *string `json:"email,omitempty" format:"email" maxLength:"160"`
	Phone                        *string `json:"phone,omitempty"`
	AvatarURL                    *string `json:"avatarUrl,omitempty"`
	DepartmentID                 *string `json:"departmentId,omitempty" format:"uuid"`
	BranchID                     *string `json:"branchId,omitempty" format:"uuid"`
	Designation                  *string `json:"designation,omitempty"`
	OrgRank                      *int32  `json:"orgRank,omitempty" minimum:"1" maximum:"999"`
	ClearOrgRank                 bool    `json:"clearOrgRank,omitempty"`
	ManagerID                    *string `json:"managerId,omitempty"`
	ClearManager                 bool    `json:"clearManager,omitempty"`
	EmploymentType               *string `json:"employmentType,omitempty"`
	StartDate                    *string `json:"startDate,omitempty"`
	ProbationEndDate             *string `json:"probationEndDate,omitempty"`
	DateOfBirth                  *string `json:"dateOfBirth,omitempty"`
	Gender                       *string `json:"gender,omitempty"`
	MaritalStatus                *string `json:"maritalStatus,omitempty"`
	PersonalEmail                *string `json:"personalEmail,omitempty"`
	CurrentAddress               *string `json:"currentAddress,omitempty"`
	EmergencyContactName         *string `json:"emergencyContactName,omitempty"`
	EmergencyContactRelationship *string `json:"emergencyContactRelationship,omitempty"`
	EmergencyContactPhone        *string `json:"emergencyContactPhone,omitempty"`
	NRCNumber                    *string `json:"nrcNumber,omitempty"`
	SSBNumber                    *string `json:"ssbNumber,omitempty"`
	Version                      *int32  `json:"version,omitempty" doc:"Optimistic concurrency control version"`
}

type UpdateEmployeeProfileInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateEmployeeProfileBody
}

type UpdateEmployeeProfileOutput struct {
	Body httpx.Response[EmployeeDetailDto]
}

// --- 6. Split Compensation (GET & PUT /api/v1/employees/{id}/compensation) ---

type EmployeeCompensationDto struct {
	EmployeeID            string                   `json:"employeeId"`
	Currency              string                   `json:"currency"`
	BaseSalary            float64                  `json:"baseSalary"`
	Allowances            float64                  `json:"allowances"`
	AllowanceBreakdown    *auth.AllowanceBreakdown `json:"allowanceBreakdown,omitempty"`
	BankName              *string                  `json:"bankName,omitempty"`
	BankAccountHolderName *string                  `json:"bankAccountHolderName,omitempty"`
	BankAccountNumber     *string                  `json:"bankAccountNumber,omitempty"`
	Version               int32                    `json:"version"`
}

type GetCompensationInput struct {
	ID string `path:"id" format:"uuid"`
}

type GetCompensationOutput struct {
	Body httpx.Response[EmployeeCompensationDto]
}

type UpdateCompensationBody struct {
	BaseSalary            float64                  `json:"baseSalary" minimum:"0"`
	Allowances            *float64                 `json:"allowances,omitempty" minimum:"0"`
	AllowanceBreakdown    *auth.AllowanceBreakdown `json:"allowanceBreakdown,omitempty"`
	BankName              *string                  `json:"bankName,omitempty"`
	BankAccountHolderName *string                  `json:"bankAccountHolderName,omitempty"`
	BankAccountNumber     *string                  `json:"bankAccountNumber,omitempty"`
	Version               *int32                   `json:"version,omitempty"`
}

type UpdateCompensationInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateCompensationBody
}

type UpdateCompensationOutput struct {
	Body httpx.Response[EmployeeCompensationDto]
}

// --- 7. Split Access & Roles (PUT /api/v1/employees/{id}/access) ---

type UpdateEmployeeAccessBody struct {
	Role    *string  `json:"role,omitempty" doc:"Base role code (cannot escalate to superadmin or org_admin)"`
	RoleIDs []string `json:"roleIds" doc:"Assigned organization role UUIDs"`
}

type UpdateEmployeeAccessInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateEmployeeAccessBody
}

type EmployeeAccessResultDto struct {
	EmployeeID  string       `json:"employeeId"`
	Role        string       `json:"role"`
	RoleID      *string      `json:"roleId,omitempty"`
	RoleIDs     []string     `json:"roleIds"`
	Roles       []RoleRefDto `json:"roles"`
	Permissions []string     `json:"permissions"`
	Version     int32        `json:"version"`
}

type UpdateEmployeeAccessOutput struct {
	Body httpx.Response[EmployeeAccessResultDto]
}

// --- 8. Split Account Status / Suspension (PATCH /api/v1/employees/{id}/status) ---

type UpdateEmployeeStatusBody struct {
	Active           bool    `json:"active"`
	EmploymentStatus *string `json:"employmentStatus,omitempty" enum:"active,suspended,resigned,terminated"`
}

type UpdateEmployeeStatusInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateEmployeeStatusBody
}

type EmployeeStatusResultDto struct {
	EmployeeID       string `json:"employeeId"`
	Active           bool   `json:"active"`
	EmploymentStatus string `json:"employmentStatus"`
	Version          int32  `json:"version"`
}

type UpdateEmployeeStatusOutput struct {
	Body httpx.Response[EmployeeStatusResultDto]
}

// --- 9. Delete, Reset Password & Leave Balances ---

type DeleteEmployeeInput struct {
	ID string `path:"id" format:"uuid"`
}

type DeletedEmployeeDto struct {
	ID string `json:"id"`
}

type DeleteEmployeeOutput struct {
	Body httpx.Response[DeletedEmployeeDto]
}

type ResetPasswordInput struct {
	ID string `path:"id" format:"uuid"`
}

type ResetPasswordResultDto struct {
	UserID             string `json:"userId"`
	Email              string `json:"email"`
	TemporaryPassword  string `json:"temporaryPassword"`
	MustChangePassword bool   `json:"mustChangePassword"`
}

type ResetPasswordOutput struct {
	Body httpx.Response[ResetPasswordResultDto]
}

type LeaveBalanceItemDto struct {
	LeaveType       string  `json:"leaveType"`
	AllocatedDays   float64 `json:"allocatedDays"`
	UsedDays        float64 `json:"usedDays"`
	PendingDays     float64 `json:"pendingDays"`
	CarriedOverDays float64 `json:"carriedOverDays"`
	AvailableDays   float64 `json:"availableDays"`
}

type GetLeaveBalancesInput struct {
	ID string `path:"id" format:"uuid"`
}

type GetLeaveBalancesOutput struct {
	Body httpx.Response[[]LeaveBalanceItemDto]
}

type UpdateLeaveBalancesBody struct {
	Entitlements map[string]float64 `json:"entitlements" doc:"Map of leaveType (Annual, Medical, Casual, Unpaid, Exam, etc.) to allocated days"`
}

type UpdateLeaveBalancesInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateLeaveBalancesBody
}

type UpdateLeaveBalancesOutput struct {
	Body httpx.Response[[]LeaveBalanceItemDto]
}

// --- 10. Bulk Import (POST /api/v1/employees/bulk-import) ---

type BulkImportEmployeeRow struct {
	Name                         string   `json:"name"`
	Email                        string   `json:"email"`
	EmployeeCode                 *string  `json:"employeeCode,omitempty"`
	Phone                        *string  `json:"phone,omitempty"`
	NRCNumber                    *string  `json:"nrcNumber,omitempty"`
	DateOfBirth                  *string  `json:"dateOfBirth,omitempty"`
	Gender                       *string  `json:"gender,omitempty"`
	MaritalStatus                *string  `json:"maritalStatus,omitempty"`
	PersonalEmail                *string  `json:"personalEmail,omitempty"`
	CurrentAddress               *string  `json:"currentAddress,omitempty"`
	EmergencyContactName         *string  `json:"emergencyContactName,omitempty"`
	EmergencyContactRelationship *string  `json:"emergencyContactRelationship,omitempty"`
	EmergencyContactPhone        *string  `json:"emergencyContactPhone,omitempty"`
	Designation                  *string  `json:"designation,omitempty"`
	DepartmentName               *string  `json:"departmentName,omitempty"`
	BranchName                   *string  `json:"branchName,omitempty"`
	ShiftName                    *string  `json:"shiftName,omitempty"`
	EmploymentType               *string  `json:"employmentType,omitempty"`
	StartDate                    *string  `json:"startDate,omitempty"`
	ProbationEndDate             *string  `json:"probationEndDate,omitempty"`
	ManagerEmail                 *string  `json:"managerEmail,omitempty"`
	ManagerCode                  *string  `json:"managerCode,omitempty"`
	Role                         *string  `json:"role,omitempty"`
	BaseSalary                   *float64 `json:"baseSalary,omitempty"`
	TransportAllowance           *float64 `json:"transportAllowance,omitempty"`
	MealAllowance                *float64 `json:"mealAllowance,omitempty"`
	OtherAllowance               *float64 `json:"otherAllowance,omitempty"`
	BankName                     *string  `json:"bankName,omitempty"`
	BankAccountHolderName        *string  `json:"bankAccountHolderName,omitempty"`
	BankAccountNumber            *string  `json:"bankAccountNumber,omitempty"`
}

type BulkImportBody struct {
	Employees []BulkImportEmployeeRow `json:"employees" minItems:"1" maxItems:"500"`
}

type BulkImportInput struct {
	Body BulkImportBody
}

type BulkImportSkippedDto struct {
	Row    int     `json:"row"`
	Email  *string `json:"email,omitempty"`
	Reason string  `json:"reason"`
}

type BulkImportCredentialDto struct {
	Name              string `json:"name"`
	Email             string `json:"email"`
	EmployeeCode      string `json:"employeeCode"`
	TemporaryPassword string `json:"temporaryPassword"`
}

type BulkImportResultDto struct {
	CreatedCount int                       `json:"createdCount"`
	SkippedCount int                       `json:"skippedCount"`
	Skipped      []BulkImportSkippedDto    `json:"skipped"`
	Credentials  []BulkImportCredentialDto `json:"credentials"`
}

type BulkImportOutput struct {
	Body httpx.Response[BulkImportResultDto]
}
