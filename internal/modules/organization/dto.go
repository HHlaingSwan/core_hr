package organization

import (
	"time"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

// --- 1. Org Chart Tree (/api/v1/organization/tree) ---

type OrgTreeNodeDto struct {
	ID             string   `json:"id"`
	EmployeeCode   string   `json:"employeeCode"`
	Name           string   `json:"name"`
	Email          string   `json:"email"`
	AvatarURL      *string  `json:"avatarUrl,omitempty"`
	Role           string   `json:"role"`
	RoleID         *string  `json:"roleId,omitempty"`
	RoleName       *string  `json:"roleName,omitempty"`
	IsOrgAdmin     bool     `json:"isOrgAdmin"`
	BranchID       *string  `json:"branchId,omitempty"`
	DepartmentID   *string  `json:"departmentId,omitempty"`
	DepartmentName *string  `json:"departmentName,omitempty"`
	Designation    *string  `json:"designation,omitempty"`
	OrgRank        *int32   `json:"orgRank"`
	RankLevel      *int32   `json:"rankLevel"`
	ManagerID      *string  `json:"managerId"`
	ManagerName    *string  `json:"managerName"`
	Permissions    []string `json:"permissions"`
	Active         bool     `json:"active"`
}

type GetOrgTreeInput struct{}

type GetOrgTreeOutput struct {
	Body httpx.Response[[]OrgTreeNodeDto]
}

// --- 2. Org Attendance Verification Settings (/api/v1/organization/attendance-settings) ---

type AttendanceSettingsDto struct {
	GPSCheck    bool   `json:"gpsCheck"`
	WifiIPCheck bool   `json:"wifiIpCheck"`
	Timezone    string `json:"timezone"`
}

type GetAttendanceSettingsInput struct{}

type GetAttendanceSettingsOutput struct {
	Body httpx.Response[AttendanceSettingsDto]
}

type UpdateAttendanceSettingsBody struct {
	GPSCheck    *bool `json:"gpsCheck,omitempty"`
	WifiIPCheck *bool `json:"wifiIpCheck,omitempty"`
}

type UpdateAttendanceSettingsInput struct {
	Body UpdateAttendanceSettingsBody
}

type UpdateAttendanceSettingsOutput struct {
	Body httpx.Response[AttendanceSettingsDto]
}

// --- 3. Office Branches (/api/v1/branches) ---

type BranchDto struct {
	ID           string    `json:"id"`
	OrgID        string    `json:"orgId"`
	Name         string    `json:"name"`
	Code         *string   `json:"code,omitempty"`
	Latitude     float64   `json:"latitude"`
	Longitude    float64   `json:"longitude"`
	RadiusMeters int32     `json:"radiusMeters"`
	Address      *string   `json:"address,omitempty"`
	AllowedIPs   []string  `json:"allowedIps"`
	IsActive     bool      `json:"isActive"`
	CreatedAt    time.Time `json:"createdAt"`
}

type ListBranchesInput struct {
	IncludeInactive bool `query:"includeInactive" default:"false" doc:"Include deactivated branches when true"`
}

type ListBranchesOutput struct {
	Body httpx.Response[[]BranchDto]
}

type CreateBranchBody struct {
	Name         string   `json:"name" minLength:"1" maxLength:"150"`
	Code         *string  `json:"code,omitempty" maxLength:"32"`
	Latitude     float64  `json:"latitude" minimum:"-90" maximum:"90"`
	Longitude    float64  `json:"longitude" minimum:"-180" maximum:"180"`
	RadiusMeters *int32   `json:"radiusMeters,omitempty" minimum:"20" maximum:"5000"`
	Address      string   `json:"address" minLength:"1" maxLength:"300"`
	AllowedIPs   []string `json:"allowedIps,omitempty"`
}

type CreateBranchInput struct {
	Body CreateBranchBody
}

type CreateBranchOutput struct {
	Body httpx.Response[BranchDto]
}

type UpdateBranchBody struct {
	Name         *string  `json:"name,omitempty" minLength:"1" maxLength:"150"`
	Code         *string  `json:"code,omitempty" maxLength:"32"`
	Latitude     *float64 `json:"latitude,omitempty" minimum:"-90" maximum:"90"`
	Longitude    *float64 `json:"longitude,omitempty" minimum:"-180" maximum:"180"`
	RadiusMeters *int32   `json:"radiusMeters,omitempty" minimum:"20" maximum:"5000"`
	Address      *string  `json:"address,omitempty" maxLength:"300"`
	AllowedIPs   []string `json:"allowedIps,omitempty"`
	IsActive     *bool    `json:"isActive,omitempty"`
}

type UpdateBranchInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateBranchBody
}

type UpdateBranchOutput struct {
	Body httpx.Response[BranchDto]
}

type DeleteBranchInput struct {
	ID string `path:"id" format:"uuid"`
}

type DeleteBranchOutput struct {
	Body httpx.Response[httpx.DeletedIDDto]
}

type ResolveMapLinkBody struct {
	URL string `json:"url" minLength:"8" maxLength:"2048" doc:"HTTPS Google Maps or maps.app.goo.gl link"`
}

type ResolveMapLinkInput struct {
	Body ResolveMapLinkBody
}

type ResolvedMapLinkDto struct {
	Latitude    float64 `json:"latitude"`
	Longitude   float64 `json:"longitude"`
	ResolvedURL string  `json:"resolvedUrl"`
}

type ResolveMapLinkOutput struct {
	Body httpx.Response[ResolvedMapLinkDto]
}

// --- 4. Departments (/api/v1/departments) ---

type DepartmentDto struct {
	ID                 string    `json:"id"`
	Name               string    `json:"name"`
	Code               string    `json:"code"`
	BranchID           *string   `json:"branchId,omitempty"`
	BranchName         *string   `json:"branchName,omitempty"`
	ParentDepartmentID *string   `json:"parentDepartmentId,omitempty"`
	LeadID             *string   `json:"leadId,omitempty"`
	CreatedAt          time.Time `json:"createdAt"`
}

type ListDepartmentsInput struct{}

type ListDepartmentsOutput struct {
	Body httpx.Response[[]DepartmentDto]
}

type UpsertDepartmentBody struct {
	Name     string  `json:"name" minLength:"1" maxLength:"120"`
	Code     *string `json:"code,omitempty" maxLength:"24"`
	BranchID string  `json:"branchId" format:"uuid"`
}

type CreateDepartmentInput struct {
	Body UpsertDepartmentBody
}

type CreateDepartmentOutput struct {
	Body httpx.Response[DepartmentDto]
}

type UpdateDepartmentInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpsertDepartmentBody
}

type UpdateDepartmentOutput struct {
	Body httpx.Response[DepartmentDto]
}

type DeleteDepartmentInput struct {
	ID string `path:"id" format:"uuid"`
}

type DeleteDepartmentOutput struct {
	Body httpx.Response[httpx.DeletedIDDto]
}
