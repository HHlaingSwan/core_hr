package attendance

import (
	"time"

	"github.com/HHlaingSwan/core_hr/internal/modules/organization"
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

// --- 1. Shifts (/api/v1/attendance/shifts) ---

type ShiftDto struct {
	ID                      *string  `json:"id"`
	OrgID                   string   `json:"orgId"`
	Name                    string   `json:"name"`
	StartTime               string   `json:"startTime" doc:"24-hour HH:mm"`
	EndTime                 string   `json:"endTime" doc:"24-hour HH:mm"`
	GracePeriodMinutes      int32    `json:"gracePeriodMinutes"`
	HalfDayThresholdMinutes int32    `json:"halfDayThresholdMinutes"`
	WorkingDays             []string `json:"workingDays"`
	BreakMinutes            int32    `json:"breakMinutes"`
	IsDefault               bool     `json:"isDefault"`
}

type ShiftsCatalogDto struct {
	DefaultShift ShiftDto   `json:"defaultShift"`
	Shifts       []ShiftDto `json:"shifts"`
}

type ListShiftsInput struct{}

type ListShiftsOutput struct {
	Body httpx.Response[ShiftsCatalogDto]
}

type CreateShiftBody struct {
	Name                    string   `json:"name" minLength:"1" maxLength:"120"`
	StartTime               string   `json:"startTime" minLength:"5" maxLength:"8" doc:"HH:mm"`
	EndTime                 string   `json:"endTime" minLength:"5" maxLength:"8" doc:"HH:mm"`
	GracePeriodMinutes      *int32   `json:"gracePeriodMinutes,omitempty" minimum:"0" maximum:"240"`
	HalfDayThresholdMinutes *int32   `json:"halfDayThresholdMinutes,omitempty" minimum:"15" maximum:"480"`
	WorkingDays             []string `json:"workingDays,omitempty"`
	BreakMinutes            *int32   `json:"breakMinutes,omitempty" minimum:"0" maximum:"240"`
	IsDefault               bool     `json:"isDefault,omitempty"`
}

type CreateShiftInput struct {
	Body CreateShiftBody
}

type CreateShiftOutput struct {
	Body httpx.Response[ShiftDto]
}

type UpdateShiftBody struct {
	Name                    *string  `json:"name,omitempty" minLength:"1" maxLength:"120"`
	StartTime               *string  `json:"startTime,omitempty" minLength:"5" maxLength:"8"`
	EndTime                 *string  `json:"endTime,omitempty" minLength:"5" maxLength:"8"`
	GracePeriodMinutes      *int32   `json:"gracePeriodMinutes,omitempty" minimum:"0" maximum:"240"`
	HalfDayThresholdMinutes *int32   `json:"halfDayThresholdMinutes,omitempty" minimum:"15" maximum:"480"`
	WorkingDays             []string `json:"workingDays,omitempty"`
	BreakMinutes            *int32   `json:"breakMinutes,omitempty" minimum:"0" maximum:"240"`
	IsDefault               *bool    `json:"isDefault,omitempty"`
}

type UpdateShiftInput struct {
	ID   string `path:"id" format:"uuid"`
	Body UpdateShiftBody
}

type UpdateShiftOutput struct {
	Body httpx.Response[ShiftDto]
}

type DeleteShiftInput struct {
	ID string `path:"id" format:"uuid"`
}

type DeleteShiftOutput struct {
	Body httpx.Response[httpx.DeletedIDDto]
}

// --- 2. Merged Clock Context (/api/v1/attendance/clock-context) ---

type ClockVerificationContextDto struct {
	GPSCheck          bool    `json:"gpsCheck"`
	WifiIPCheck       bool    `json:"wifiIpCheck"`
	CallerIP          string  `json:"callerIp"`
	IPMatched         bool    `json:"ipMatched"`
	MatchedBranchID   *string `json:"matchedBranchId,omitempty"`
	MatchedBranchName *string `json:"matchedBranchName,omitempty"`
}

type TodayPunchRecordDto struct {
	ID             string  `json:"id"`
	Date           string  `json:"date"`
	Status         string  `json:"status"`
	ApprovalStatus string  `json:"approvalStatus"`
	ClockInTime    *string `json:"clockInTime"`
	ClockOutTime   *string `json:"clockOutTime"`
	WorkMinutes    int32   `json:"workMinutes"`
	WorkHours      float64 `json:"workHours"`
	LateMinutes    int32   `json:"lateMinutes"`
	LocationName   *string `json:"locationName,omitempty"`
	Note           *string `json:"note,omitempty"`
}

type MonthAttendanceStatsDto struct {
	TotalWorkingDays int     `json:"totalWorkingDays"`
	PresentDays      int32   `json:"presentDays"`
	RemoteDays       int32   `json:"remoteDays"`
	LateDays         int32   `json:"lateDays"`
	OnLeaveDays      int32   `json:"onLeaveDays"`
	AbsentDays       int32   `json:"absentDays"`
	TotalWorkMinutes int32   `json:"totalWorkMinutes"`
	TotalWorkHours   float64 `json:"totalWorkHours"`
}

type ClockContextDto struct {
	Date           string                      `json:"date"`
	CurrentStatus  string                      `json:"currentStatus" doc:"not_checked_in | checked_in | checked_out"`
	TodayRecord    *TodayPunchRecordDto        `json:"todayRecord"`
	MonthSummary   MonthAttendanceStatsDto     `json:"monthSummary"`
	EffectiveShift ShiftDto                    `json:"effectiveShift"`
	Verification   ClockVerificationContextDto `json:"verification"`
	Branches       []organization.BranchDto    `json:"branches"`
}

type GetClockContextInput struct{}

type GetClockContextOutput struct {
	Body httpx.Response[ClockContextDto]
}

// --- 3. Tagged Check-In / Check-Out & Proxy Punch ---

type PunchBody struct {
	Latitude          *float64 `json:"latitude,omitempty" minimum:"-90" maximum:"90"`
	Longitude         *float64 `json:"longitude,omitempty" minimum:"-180" maximum:"180"`
	Accuracy          *float64 `json:"accuracy,omitempty" minimum:"0"`
	DeviceID          *string  `json:"deviceId,omitempty" maxLength:"120"`
	IsMockLocation    bool     `json:"isMockLocation,omitempty"`
	Address           *string  `json:"address,omitempty" maxLength:"300"`
	IsRemoteConfirmed bool     `json:"isRemoteConfirmed,omitempty"`
	RemoteReason      *string  `json:"remoteReason,omitempty" maxLength:"500"`
	Note              *string  `json:"note,omitempty" maxLength:"500"`
}

type PunchInput struct {
	Body PunchBody
}

type RemotePromptDto struct {
	NearestBranchID   *string `json:"nearestBranchId,omitempty"`
	NearestBranchName string  `json:"nearestBranchName"`
	DistanceMeters    *int32  `json:"distanceMeters,omitempty"`
	CallerIP          string  `json:"callerIp"`
	Message           string  `json:"message"`
}

type RecordedPunchDto struct {
	TodayPunchRecordDto
	IsOutsideGeofence   bool   `json:"isOutsideGeofence"`
	VerifiedBy          string `json:"verifiedBy" doc:"wifi_ip | gps | remote | manual"`
	VerificationMessage string `json:"verificationMessage"`
}

// PunchOutcomeDto replaces the ambiguous untagged union with an explicit discriminator tag.
type PunchOutcomeDto struct {
	Outcome string            `json:"outcome" doc:"recorded | prompt_required"`
	Record  *RecordedPunchDto `json:"record,omitempty"`
	Prompt  *RemotePromptDto  `json:"prompt,omitempty"`
}

type PunchOutput struct {
	Body httpx.Response[PunchOutcomeDto]
}

type ProxyPunchBody struct {
	TargetUserID string  `json:"targetUserId" format:"uuid"`
	BranchID     string  `json:"branchId" format:"uuid"`
	PunchType    string  `json:"punchType" enum:"check_in,check_out"`
	Date         *string `json:"date,omitempty" doc:"YYYY-MM-DD (defaults to today in org timezone)"`
	Time         *string `json:"time,omitempty" doc:"24-hour HH:mm or HH:mm:ss"`
	Reason       string  `json:"reason" minLength:"1" maxLength:"500"`
	Note         *string `json:"note,omitempty" maxLength:"500"`
}

type ProxyPunchInput struct {
	Body ProxyPunchBody
}

type ProxyPunchOutput struct {
	Body httpx.Response[TodayPunchRecordDto]
}

// --- 4. Own History, Merged Daily Records, Single Employee Month & Split Monthly Summary ---

type AttendanceRecordRowDto struct {
	RecordID         *string  `json:"recordId"`
	UserID           string   `json:"userId"`
	EmployeeCode     string   `json:"employeeCode,omitempty"`
	EmployeeName     string   `json:"employeeName,omitempty"`
	DepartmentName   string   `json:"departmentName,omitempty"`
	Designation      string   `json:"designation,omitempty"`
	Date             string   `json:"date"`
	Status           string   `json:"status"`
	ApprovalStatus   *string  `json:"approvalStatus,omitempty"`
	ClockInTime      *string  `json:"clockInTime"`
	ClockOutTime     *string  `json:"clockOutTime"`
	WorkMinutes      int32    `json:"workMinutes"`
	WorkHours        float64  `json:"workHours"`
	LateMinutes      int32    `json:"lateMinutes"`
	UndertimeMinutes int32    `json:"undertimeMinutes"`
	Latitude         *float64 `json:"latitude,omitempty"`
	Longitude        *float64 `json:"longitude,omitempty"`
	LocationName     *string  `json:"locationName,omitempty"`
	Source           *string  `json:"source,omitempty"`
	IsRegularized    bool     `json:"isRegularized"`
	RegularizeReason *string  `json:"regularizeReason,omitempty"`
	Note             *string  `json:"note,omitempty"`
}

type MyHistoryInput struct {
	Month string `query:"month" doc:"YYYY-MM (defaults to current month)"`
}

type MyHistoryOutput struct {
	Body httpx.Response[[]AttendanceRecordRowDto]
}

type DailyAttendanceCountsDto struct {
	Total   int `json:"total"`
	Present int `json:"present"`
	Late    int `json:"late"`
	Remote  int `json:"remote"`
	OnLeave int `json:"onLeave"`
	Absent  int `json:"absent"`
}

type DailyRecordsPayloadDto struct {
	Date    string                   `json:"date"`
	Scope   string                   `json:"scope"`
	Counts  DailyAttendanceCountsDto `json:"counts"`
	Records []AttendanceRecordRowDto `json:"records"`
}

type ListDailyRecordsInput struct {
	Date   string `query:"date" doc:"YYYY-MM-DD (defaults to today)"`
	Scope  string `query:"scope" default:"org" enum:"org,team"`
	Status string `query:"status" doc:"all | present | late | remote | on_leave | absent"`
	Search string `query:"search" maxLength:"120"`
	Limit  int    `query:"limit" default:"25" minimum:"1" maximum:"100"`
	Offset int    `query:"offset" default:"0" minimum:"0"`
}

type ListDailyRecordsOutput struct {
	Body httpx.PageResponse[AttendanceRecordRowDto]
}

type DailyRecordsWithCountsOutput struct {
	Body struct {
		Data DailyRecordsPayloadDto `json:"data"`
		Meta httpx.PageMeta         `json:"meta"`
	}
}

type GetEmployeeMonthInput struct {
	UserID string `path:"userId" format:"uuid"`
	Month  string `query:"month" doc:"YYYY-MM"`
}

type EmployeeMonthPayloadDto struct {
	UserID  string                   `json:"userId"`
	Month   string                   `json:"month"`
	Records []AttendanceRecordRowDto `json:"records"`
}

type GetEmployeeMonthOutput struct {
	Body httpx.Response[EmployeeMonthPayloadDto]
}

// MonthlyAttendanceSummaryDto is the pure attendance matrix split from v1.0.0 /monthly-report (ZERO salary/bank fields!).
type MonthlyDayCellDto struct {
	Date             string  `json:"date"`
	Day              int     `json:"day"`
	DayOfWeek        string  `json:"dow"`
	Status           string  `json:"status"`
	ClockInTime      *string `json:"clockInTime"`
	ClockOutTime     *string `json:"clockOutTime"`
	WorkHours        float64 `json:"workHours"`
	LateMinutes      int32   `json:"lateMinutes"`
	UndertimeMinutes int32   `json:"undertimeMinutes"`
	Note             *string `json:"note"`
}

type EmployeeMonthlyAttendanceStatsDto struct {
	WorkingDaysInMonth    int     `json:"workingDaysInMonth"`
	PresentDays           int     `json:"presentDays"`
	LateDays              int     `json:"lateDays"`
	HalfDays              int     `json:"halfDays"`
	RemoteDays            int     `json:"remoteDays"`
	PaidLeaveDays         float64 `json:"paidLeaveDays"`
	UnpaidLeaveDays       float64 `json:"unpaidLeaveDays"`
	AbsentDays            int     `json:"absentDays"`
	HolidayDays           int     `json:"holidayDays"`
	WeekendDays           int     `json:"weekendDays"`
	UpcomingDays          int     `json:"upcomingDays"`
	WorkedDays            float64 `json:"workedDays"`
	PayableDays           float64 `json:"payableDays"`
	TotalWorkHours        float64 `json:"totalWorkHours"`
	TotalLateMinutes      int32   `json:"totalLateMinutes"`
	TotalUndertimeMinutes int32   `json:"totalUndertimeMinutes"`
}

type MonthlyEmployeeAttendanceRowDto struct {
	UserID         string                            `json:"userId"`
	EmployeeCode   string                            `json:"employeeCode"`
	EmployeeName   string                            `json:"employeeName"`
	DepartmentID   *string                           `json:"departmentId,omitempty"`
	DepartmentName string                            `json:"departmentName"`
	BranchID       *string                           `json:"branchId,omitempty"`
	BranchName     string                            `json:"branchName"`
	Designation    string                            `json:"designation"`
	ShiftName      string                            `json:"shiftName"`
	Attendance     EmployeeMonthlyAttendanceStatsDto `json:"attendance"`
	Daily          []MonthlyDayCellDto               `json:"daily,omitempty"`
}

type ListMonthlySummaryInput struct {
	Month        string `query:"month" doc:"YYYY-MM"`
	BranchID     string `query:"branchId"`
	DepartmentID string `query:"departmentId"`
	Search       string `query:"search" maxLength:"120"`
	IncludeDaily bool   `query:"includeDaily" default:"true"`
	Limit        int    `query:"limit" default:"25" minimum:"1" maximum:"100"`
	Offset       int    `query:"offset" default:"0" minimum:"0"`
}

type MonthlyAttendanceSummaryPayloadDto struct {
	Month       string                            `json:"month"`
	StartDate   string                            `json:"startDate"`
	EndDate     string                            `json:"endDate"`
	DaysInMonth int                               `json:"daysInMonth"`
	Employees   []MonthlyEmployeeAttendanceRowDto `json:"employees"`
}

type ListMonthlySummaryOutput struct {
	Body struct {
		Data MonthlyAttendanceSummaryPayloadDto `json:"data"`
		Meta httpx.PageMeta                     `json:"meta"`
	}
}

// --- 5. Manual Override, Reset Day (Query Param, No DELETE Body!), Bulk Override & Regularizations ---

type ManualOverrideBody struct {
	ClockInTime  *string `json:"clockInTime,omitempty" doc:"24-hour HH:mm"`
	ClockOutTime *string `json:"clockOutTime,omitempty" doc:"24-hour HH:mm"`
	Status       *string `json:"status,omitempty" enum:"present,late,half_day,remote,absent,on_leave"`
	Reason       string  `json:"reason" minLength:"1" maxLength:"500"`
}

type ManualOverrideInput struct {
	UserID string `path:"userId" format:"uuid"`
	Date   string `path:"date" doc:"YYYY-MM-DD"`
	Body   ManualOverrideBody
}

type ManualOverrideOutput struct {
	Body httpx.Response[TodayPunchRecordDto]
}

type ResetDayInput struct {
	UserID string `path:"userId" format:"uuid"`
	Date   string `path:"date" doc:"YYYY-MM-DD"`
	Reason string `query:"reason" minLength:"1" maxLength:"500" required:"true"`
}

type ResetDayResultDto struct {
	Deleted bool `json:"deleted"`
}

type ResetDayOutput struct {
	Body httpx.Response[ResetDayResultDto]
}

type BulkOverrideEntry struct {
	UserID       *string `json:"userId,omitempty"`
	EmployeeCode *string `json:"employeeCode,omitempty"`
	Date         string  `json:"date"`
	ClockInTime  *string `json:"clockInTime,omitempty"`
	ClockOutTime *string `json:"clockOutTime,omitempty"`
	Status       *string `json:"status,omitempty"`
	Reason       *string `json:"reason,omitempty"`
}

type BulkOverrideBody struct {
	Entries       []BulkOverrideEntry `json:"entries" minItems:"1" maxItems:"1000"`
	DefaultReason *string             `json:"defaultReason,omitempty" maxLength:"500"`
}

type BulkOverrideInput struct {
	Body BulkOverrideBody
}

type BulkOverrideResultDto struct {
	UpdatedCount int      `json:"updatedCount"`
	SkippedCount int      `json:"skippedCount"`
	Errors       []string `json:"errors"`
}

type BulkOverrideOutput struct {
	Body httpx.Response[BulkOverrideResultDto]
}

type CreateRegularizationBody struct {
	Date              string  `json:"date" minLength:"10" maxLength:"10"`
	RequestedClockIn  *string `json:"requestedClockIn,omitempty"`
	RequestedClockOut *string `json:"requestedClockOut,omitempty"`
	Reason            string  `json:"reason" minLength:"1" maxLength:"500"`
}

type CreateRegularizationInput struct {
	Body CreateRegularizationBody
}

type RegularizationDto struct {
	ID                 string    `json:"id"`
	UserID             string    `json:"userId"`
	AttendanceRecordID *string   `json:"attendanceRecordId,omitempty"`
	Date               string    `json:"date"`
	RequestedClockIn   *string   `json:"requestedClockIn,omitempty"`
	RequestedClockOut  *string   `json:"requestedClockOut,omitempty"`
	Reason             string    `json:"reason"`
	Status             string    `json:"status"`
	ApproverComment    *string   `json:"approverComment,omitempty"`
	CreatedAt          time.Time `json:"createdAt"`
}

type CreateRegularizationOutput struct {
	Body httpx.Response[RegularizationDto]
}

type ListMyRegularizationsInput struct{}

type ListMyRegularizationsOutput struct {
	Body httpx.Response[[]RegularizationDto]
}

type ReviewDecisionBody struct {
	Action  string  `json:"action" enum:"approve,reject"`
	Comment *string `json:"comment,omitempty" maxLength:"500"`
}

type ReviewAttendanceItemInput struct {
	ID   string `path:"id" format:"uuid"`
	Body ReviewDecisionBody
}

type ReviewAttendanceResultDto struct {
	ID      string  `json:"id"`
	Status  string  `json:"status"`
	Comment *string `json:"comment,omitempty"`
}

type ReviewAttendanceItemOutput struct {
	Body httpx.Response[ReviewAttendanceResultDto]
}
