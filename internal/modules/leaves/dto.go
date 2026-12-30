package leaves

import (
	"time"

	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

type LeaveBalanceDto struct {
	LeaveType       string  `json:"leaveType"`
	AllocatedDays   float64 `json:"allocatedDays"`
	UsedDays        float64 `json:"usedDays"`
	PendingDays     float64 `json:"pendingDays"`
	CarriedOverDays float64 `json:"carriedOverDays"`
	AvailableDays   float64 `json:"availableDays"`
}

type GetMyBalancesInput struct{}

type GetMyBalancesOutput struct {
	Body httpx.Response[[]LeaveBalanceDto]
}

type LeaveRequestDto struct {
	ID               string    `json:"id"`
	Code             string    `json:"code"`
	Version          int32     `json:"version"`
	EmployeeID       string    `json:"employeeId"`
	EmployeeName     string    `json:"employeeName"`
	EmployeeCode     string    `json:"employeeCode"`
	DepartmentName   string    `json:"departmentName"`
	AvatarURL        *string   `json:"avatarUrl,omitempty"`
	LeaveType        string    `json:"leaveType"`
	StartDate        string    `json:"startDate"`
	EndDate          string    `json:"endDate"`
	DaysCount        float64   `json:"daysCount"`
	IsHalfDay        bool      `json:"isHalfDay"`
	HalfDayPeriod    *string   `json:"halfDayPeriod,omitempty"`
	Reason           string    `json:"reason"`
	Status           string    `json:"status" doc:"pending_manager | approved | rejected | cancelled"`
	ApproverID       *string   `json:"approverId,omitempty"`
	ApproverName     *string   `json:"approverName,omitempty"`
	ManagerComment   *string   `json:"managerComment,omitempty"`
	HROverrideReason *string   `json:"hrOverrideReason,omitempty"`
	AttachmentURL    *string   `json:"attachmentUrl,omitempty"`
	AppliedOn        time.Time `json:"appliedOn"`
	UpdatedAt        time.Time `json:"updatedAt"`
}

type LeaveAuditStepDto struct {
	ID         string    `json:"id"`
	Action     string    `json:"action"`
	FromStatus *string   `json:"fromStatus,omitempty"`
	ToStatus   *string   `json:"toStatus,omitempty"`
	Comment    *string   `json:"comment,omitempty"`
	ActorID    *string   `json:"actorId,omitempty"`
	ActorName  string    `json:"actorName"`
	ActorRole  string    `json:"actorRole"`
	CreatedAt  time.Time `json:"createdAt"`
}

type LeaveRequestDetailDto struct {
	LeaveRequestDto
	CanApprove          bool                `json:"canApprove"`
	IsEmergencyOverride bool                `json:"isEmergencyOverride"`
	RemainingBalance    *float64            `json:"remainingBalance,omitempty"`
	AllocatedDays       *float64            `json:"allocatedDays,omitempty"`
	UsedDays            *float64            `json:"usedDays,omitempty"`
	EmployeeBalances    []LeaveBalanceDto   `json:"employeeBalances,omitempty"`
	AuditTrail          []LeaveAuditStepDto `json:"auditTrail"`
}

type LeaveRecordItemDto struct {
	ID               string            `json:"id"`
	Code             string            `json:"code"`
	Version          int32             `json:"version"`
	EmployeeID       string            `json:"employeeId"`
	EmployeeName     string            `json:"employeeName"`
	EmployeeCode     string            `json:"employeeCode"`
	DepartmentName   string            `json:"departmentName"`
	Designation      *string           `json:"designation,omitempty"`
	AvatarURL        *string           `json:"avatarUrl,omitempty"`
	LeaveType        string            `json:"leaveType"`
	StartDate        string            `json:"startDate"`
	EndDate          string            `json:"endDate"`
	DaysCount        float64           `json:"daysCount"`
	IsHalfDay        bool              `json:"isHalfDay"`
	HalfDayPeriod    *string           `json:"halfDayPeriod,omitempty"`
	Reason           string            `json:"reason"`
	Status           string            `json:"status"`
	ApproverID       *string           `json:"approverId,omitempty"`
	ApproverName     *string           `json:"approverName,omitempty"`
	AppliedOn        time.Time         `json:"appliedOn"`
	RemainingBalance *float64          `json:"remainingBalance"`
	AllocatedDays    *float64          `json:"allocatedDays"`
	UsedDays         *float64          `json:"usedDays"`
	EmployeeBalances []LeaveBalanceDto `json:"employeeBalances"`
}

type LeaveRecordsSummaryDto struct {
	ThisMonthEmployees int     `json:"thisMonthEmployees"`
	ThisMonthDays      float64 `json:"thisMonthDays"`
	OnLeaveToday       int     `json:"onLeaveToday"`
}

type LeaveRecordsPayloadDto struct {
	Year        int                    `json:"year"`
	Departments []string               `json:"departments"`
	Summary     LeaveRecordsSummaryDto `json:"summary"`
	Records     []LeaveRecordItemDto   `json:"records"`
}

type ListLeaveRecordsInput struct {
	Year       int    `query:"year" minimum:"0" maximum:"2100"`
	Month      int    `query:"month" minimum:"0" maximum:"12"`
	Status     string `query:"status" default:"approved"`
	LeaveType  string `query:"leaveType"`
	Department string `query:"department"`
	Search     string `query:"search"`
}

type ListLeaveRecordsOutput struct {
	Body httpx.Response[LeaveRecordsPayloadDto]
}

type ListMyLeavesInput struct {
	Limit  int `query:"limit" default:"30" minimum:"1" maximum:"100"`
	Offset int `query:"offset" default:"0" minimum:"0"`
}

type ListMyLeavesOutput struct {
	Body httpx.PageResponse[LeaveRequestDto]
}

type GetLeaveDetailInput struct {
	ID string `path:"id" format:"uuid"`
}

type GetLeaveDetailOutput struct {
	Body httpx.Response[LeaveRequestDetailDto]
}

type CreateLeaveBody struct {
	LeaveType     string  `json:"leaveType" minLength:"1" maxLength:"40"`
	StartDate     string  `json:"startDate" minLength:"10" maxLength:"10" doc:"YYYY-MM-DD"`
	EndDate       string  `json:"endDate" minLength:"10" maxLength:"10" doc:"YYYY-MM-DD"`
	IsHalfDay     bool    `json:"isHalfDay"`
	HalfDayPeriod *string `json:"halfDayPeriod,omitempty" enum:"am,pm"`
	Reason        string  `json:"reason" minLength:"1" maxLength:"1000"`
	AttachmentURL *string `json:"attachmentUrl,omitempty" maxLength:"2048"`
}

type CreateLeaveInput struct {
	Body CreateLeaveBody
}

type CreateLeaveOutput struct {
	Body httpx.Response[LeaveRequestDto]
}

type ReviewLeaveBody struct {
	Action  string  `json:"action" enum:"approve,reject"`
	Comment *string `json:"comment,omitempty" maxLength:"1000"`
	Version *int32  `json:"version,omitempty"`
}

type ReviewLeaveInput struct {
	ID   string `path:"id" format:"uuid"`
	Body ReviewLeaveBody
}

type ReviewLeaveResultDto struct {
	ID                  string  `json:"id"`
	Code                string  `json:"code"`
	Version             int32   `json:"version"`
	EmployeeID          string  `json:"employeeId"`
	EmployeeName        string  `json:"employeeName"`
	LeaveType           string  `json:"leaveType"`
	DaysCount           float64 `json:"daysCount"`
	Status              string  `json:"status"`
	ManagerComment      *string `json:"managerComment,omitempty"`
	IsEmergencyOverride bool    `json:"isEmergencyOverride"`
	HROverrideReason    *string `json:"hrOverrideReason,omitempty"`
	ReviewedBy          string  `json:"reviewedBy"`
}

type ReviewLeaveOutput struct {
	Body httpx.Response[ReviewLeaveResultDto]
}

// --- Policies & Holidays ---

type LeavePolicyDto struct {
	ID                       string  `json:"id"`
	LeaveType                string  `json:"leaveType"`
	AnnualEntitlement        float64 `json:"annualEntitlement"`
	AllowHalfDay             bool    `json:"allowHalfDay"`
	MedicalCertThresholdDays int32   `json:"medicalCertThresholdDays"`
	IsActive                 bool    `json:"isActive"`
}

type ListPoliciesInput struct{}

type ListPoliciesOutput struct {
	Body httpx.Response[[]LeavePolicyDto]
}

type UpsertPolicyItem struct {
	LeaveType                string  `json:"leaveType" minLength:"1" maxLength:"40"`
	AnnualEntitlement        float64 `json:"annualEntitlement" minimum:"0" maximum:"365"`
	AllowHalfDay             bool    `json:"allowHalfDay"`
	MedicalCertThresholdDays int32   `json:"medicalCertThresholdDays" minimum:"0" maximum:"365"`
	IsActive                 *bool   `json:"isActive,omitempty"`
}

type UpdatePoliciesBody struct {
	Policies []UpsertPolicyItem `json:"policies" minItems:"1" maxItems:"20"`
}

type UpdatePoliciesInput struct {
	Body UpdatePoliciesBody
}

type UpdatePoliciesOutput struct {
	Body httpx.Response[[]LeavePolicyDto]
}

type HolidayDto struct {
	ID           string  `json:"id"`
	Name         string  `json:"name"`
	Date         string  `json:"date"`
	Year         int32   `json:"year"`
	BranchID     *string `json:"branchId"`
	BranchName   *string `json:"branchName"`
	IsSubstitute bool    `json:"isSubstitute"`
}

type ListHolidaysInput struct {
	Year     int    `query:"year" minimum:"0" maximum:"2100"`
	BranchID string `query:"branchId"`
}

type ListHolidaysOutput struct {
	Body httpx.Response[[]HolidayDto]
}

type CreateHolidayBody struct {
	Name         string  `json:"name" minLength:"1" maxLength:"150"`
	Date         string  `json:"date" minLength:"10" maxLength:"10"`
	BranchID     *string `json:"branchId,omitempty"`
	IsSubstitute bool    `json:"isSubstitute"`
}

type CreateHolidayInput struct {
	Body CreateHolidayBody
}

type CreateHolidayOutput struct {
	Body httpx.Response[HolidayDto]
}

type UpdateHolidayInput struct {
	ID   string `path:"id" format:"uuid"`
	Body CreateHolidayBody
}

type UpdateHolidayOutput struct {
	Body httpx.Response[HolidayDto]
}

type DeleteHolidayInput struct {
	ID string `path:"id" format:"uuid"`
}

type DeleteHolidayOutput struct {
	Body httpx.Response[httpx.DeletedIDDto]
}
