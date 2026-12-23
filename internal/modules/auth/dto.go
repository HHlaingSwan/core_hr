package auth

import "github.com/HHlaingSwan/core_hr/internal/platform/httpx"

type AllowanceBreakdown struct {
	Transport float64 `json:"transport,omitempty" doc:"Monthly transport allowance"`
	Meal      float64 `json:"meal,omitempty" doc:"Monthly meal allowance"`
	Other     float64 `json:"other,omitempty" doc:"Monthly other allowance"`
}

type TokenPairDto struct {
	AccessToken  string `json:"accessToken" doc:"JWT access token (valid for 1 hour)"`
	RefreshToken string `json:"refreshToken" doc:"Opaque/JWT refresh token (valid for 14 days, rotated on use)"`
	ExpiresIn    int    `json:"expiresIn" doc:"Access token lifetime in seconds"`
}

type RegisteredOrgSummaryDto struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Code     string `json:"code"`
	Currency string `json:"currency"`
}

// UserProfileDto unifies user profile field names across /auth and /employees in /api/v1.
type UserProfileDto struct {
	ID                           string              `json:"id"`
	OrgID                        *string             `json:"orgId,omitempty"`
	IsOrgAdmin                   bool                `json:"isOrgAdmin"`
	BranchID                     *string             `json:"branchId,omitempty"`
	BranchName                   *string             `json:"branchName,omitempty"`
	EmployeeCode                 string              `json:"employeeCode"`
	Name                         string              `json:"name"`
	Email                        string              `json:"email"`
	Phone                        *string             `json:"phone,omitempty"`
	AvatarURL                    *string             `json:"avatarUrl,omitempty"`
	Role                         string              `json:"role" doc:"Canonical snake_case role code"`
	RoleID                       *string             `json:"roleId,omitempty"`
	RoleIDs                      []string            `json:"roleIds"`
	DepartmentID                 *string             `json:"departmentId,omitempty"`
	DepartmentName               string              `json:"departmentName"`
	Designation                  string              `json:"designation"`
	Permissions                  []string            `json:"permissions"`
	MustChangePassword           bool                `json:"mustChangePassword"`
	StartDate                    *string             `json:"startDate,omitempty"`
	ProbationEndDate             *string             `json:"probationEndDate,omitempty"`
	EmploymentType               *string             `json:"employmentType,omitempty"`
	EmploymentStatus             *string             `json:"employmentStatus,omitempty"`
	ManagerID                    *string             `json:"managerId,omitempty"`
	ManagerName                  *string             `json:"managerName,omitempty"`
	NRCNumber                    *string             `json:"nrcNumber,omitempty"`
	SSBNumber                    *string             `json:"ssbNumber,omitempty"`
	DateOfBirth                  *string             `json:"dateOfBirth,omitempty"`
	Gender                       *string             `json:"gender,omitempty"`
	MaritalStatus                *string             `json:"maritalStatus,omitempty"`
	PersonalEmail                *string             `json:"personalEmail,omitempty"`
	CurrentAddress               *string             `json:"currentAddress,omitempty"`
	EmergencyContactName         *string             `json:"emergencyContactName,omitempty"`
	EmergencyContactRelationship *string             `json:"emergencyContactRelationship,omitempty"`
	EmergencyContactPhone        *string             `json:"emergencyContactPhone,omitempty"`
	BankName                     *string             `json:"bankName,omitempty"`
	BankAccountHolderName        *string             `json:"bankAccountHolderName,omitempty"`
	BankAccountNumber            *string             `json:"bankAccountNumber,omitempty"`
	BaseSalary                   *float64            `json:"baseSalary,omitempty"`
	Allowances                   *float64            `json:"allowances,omitempty"`
	AllowanceBreakdown           *AllowanceBreakdown `json:"allowanceBreakdown,omitempty"`
}

// --- 1. POST /api/v1/auth/register-org ---

type RegisterOrgBody struct {
	OrgName       string   `json:"orgName" minLength:"1" maxLength:"150" doc:"Legal or display organization name"`
	OrgCode       string   `json:"orgCode" minLength:"2" maxLength:"16" doc:"Short unique organization code (e.g. OMNI)"`
	AdminName     string   `json:"adminName" minLength:"1" maxLength:"120" doc:"Full name of primary organization administrator"`
	AdminEmail    string   `json:"adminEmail" format:"email" maxLength:"160" doc:"Login email for primary administrator"`
	AdminPassword string   `json:"adminPassword" minLength:"8" maxLength:"128" doc:"Initial administrator password (min 8 chars)"`
	TaxID         *string  `json:"taxId,omitempty" maxLength:"80"`
	Phone         *string  `json:"phone,omitempty" maxLength:"40"`
	Address       *string  `json:"address,omitempty" maxLength:"300"`
	OfficeName    *string  `json:"officeName,omitempty" maxLength:"150"`
	OfficeLat     *float64 `json:"officeLat,omitempty" minimum:"-90" maximum:"90"`
	OfficeLng     *float64 `json:"officeLng,omitempty" minimum:"-180" maximum:"180"`
	OfficeRadius  *int32   `json:"officeRadius,omitempty" minimum:"20" maximum:"5000"`
}

type RegisterOrgInput struct {
	Body RegisterOrgBody
}

type RegisterOrgResult struct {
	Organization RegisteredOrgSummaryDto `json:"organization"`
	User         UserProfileDto          `json:"user"`
	Tokens       TokenPairDto            `json:"tokens"`
}

type RegisterOrgOutput struct {
	Body httpx.Response[RegisterOrgResult]
}

// --- 2. POST /api/v1/auth/login ---

type LoginBody struct {
	Email    string  `json:"email" minLength:"1" maxLength:"160" doc:"User email address"`
	Password string  `json:"password" minLength:"1" maxLength:"128" doc:"Account password"`
	Client   *string `json:"client,omitempty" enum:"web,mobile" doc:"Client platform identifier"`
}

type LoginInput struct {
	Body LoginBody
}

type LoginResult struct {
	User   UserProfileDto `json:"user"`
	Tokens TokenPairDto   `json:"tokens"`
}

type LoginOutput struct {
	Body httpx.Response[LoginResult]
}

// --- 3. POST /api/v1/auth/refresh ---

type RefreshBody struct {
	RefreshToken string `json:"refreshToken" minLength:"10" doc:"Active refresh token"`
}

type RefreshInput struct {
	Body RefreshBody
}

type RefreshOutput struct {
	Body httpx.Response[TokenPairDto]
}

// --- 4. POST /api/v1/auth/logout ---

type LogoutBody struct {
	RefreshToken *string `json:"refreshToken,omitempty" doc:"Refresh token to revoke immediately"`
	RevokeAll    bool    `json:"revokeAll,omitempty" doc:"When true, revokes all active sessions for the authenticated user"`
}

type LogoutInput struct {
	Authorization string     `header:"Authorization" doc:"Optional Bearer access token"`
	Body          LogoutBody `required:"false"`
}

type LogoutResult struct {
	Revoked bool `json:"revoked"`
}

type LogoutOutput struct {
	Body httpx.Response[LogoutResult]
}

// --- 5. POST /api/v1/auth/change-password ---

type ChangePasswordBody struct {
	CurrentPassword *string `json:"currentPassword,omitempty" maxLength:"128"`
	NewPassword     string  `json:"newPassword" minLength:"8" maxLength:"128"`
}

type ChangePasswordInput struct {
	Body ChangePasswordBody
}

type ChangePasswordResult struct {
	Updated bool `json:"updated"`
}

type ChangePasswordOutput struct {
	Body httpx.Response[ChangePasswordResult]
}

// --- 6. GET /api/v1/auth/me ---

type GetMeInput struct {
	View string `query:"view" default:"full" enum:"session,full" doc:"Projection mode: 'session' for lean app-shell hydration, 'full' for complete profile"`
}

type GetMeOutput struct {
	Body httpx.Response[UserProfileDto]
}

// --- 7. PATCH /api/v1/auth/me ---

type UpdateMeBody struct {
	Phone          *string `json:"phone,omitempty" maxLength:"40"`
	CurrentAddress *string `json:"currentAddress,omitempty" maxLength:"400"`
	AvatarURL      *string `json:"avatarUrl,omitempty" maxLength:"2048" doc:"HTTPS/CDN avatar URL (or legacy data URL)"`
}

type UpdateMeInput struct {
	Body UpdateMeBody
}

type UpdatedSelfProfileDto struct {
	ID             string  `json:"id"`
	Phone          *string `json:"phone,omitempty"`
	CurrentAddress *string `json:"currentAddress,omitempty"`
	AvatarURL      *string `json:"avatarUrl,omitempty"`
}

type UpdateMeOutput struct {
	Body httpx.Response[UpdatedSelfProfileDto]
}
