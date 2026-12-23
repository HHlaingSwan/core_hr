package payroll

import (
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

type PayrollCalcConfigDto struct {
	TaxRatePct         float64 `json:"taxRatePct"`
	SsbEmployeeRatePct float64 `json:"ssbEmployeeRatePct"`
	SsbEmployerRatePct float64 `json:"ssbEmployerRatePct"`
	SsbCap             float64 `json:"ssbCap"`
}

type PayrollAttendanceStatsDto struct {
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
	TotalLateMinutes      int     `json:"totalLateMinutes"`
	TotalUndertimeMinutes int     `json:"totalUndertimeMinutes"`
	OvertimeHours         float64 `json:"overtimeHours"`
}

type PayrollSalaryBreakdownDto struct {
	Currency                 string `json:"currency"`
	BaseSalary               int64  `json:"baseSalary"`
	Allowances               int64  `json:"allowances"`
	DailyRate                int64  `json:"dailyRate"`
	HourlyRate               int64  `json:"hourlyRate"`
	OvertimePay              int64  `json:"overtimePay"`
	ClaimsReimbursement      int64  `json:"claimsReimbursement"`
	GrossEarnings            int64  `json:"grossEarnings"`
	LateDeduction            int64  `json:"lateDeduction"`
	UndertimeDeduction       int64  `json:"undertimeDeduction"`
	AbsentDeduction          int64  `json:"absentDeduction"`
	UnpaidLeaveDeduction     int64  `json:"unpaidLeaveDeduction"`
	TotalAttendanceDeduction int64  `json:"totalAttendanceDeduction"`
	SsbEmployee              int64  `json:"ssbEmployee"`
	SsbEmployer              int64  `json:"ssbEmployer"`
	IncomeTax                int64  `json:"incomeTax"`
	LoanInstallment          int64  `json:"loanInstallment"`
	TotalDeductions          int64  `json:"totalDeductions"`
	NetPay                   int64  `json:"netPay"`
}

type PayrollEmployeePreviewDto struct {
	UserID            string                    `json:"userId"`
	EmployeeCode      string                    `json:"employeeCode"`
	EmployeeName      string                    `json:"employeeName"`
	Email             string                    `json:"email"`
	BranchID          *string                   `json:"branchId"`
	BranchName        string                    `json:"branchName"`
	DepartmentID      *string                   `json:"departmentId"`
	DepartmentName    string                    `json:"departmentName"`
	Designation       string                    `json:"designation"`
	ShiftName         string                    `json:"shiftName"`
	BankName          *string                   `json:"bankName"`
	BankAccountMasked *string                   `json:"bankAccountMasked"`
	TaxNumberMasked   *string                   `json:"taxNumberMasked"`
	Attendance        PayrollAttendanceStatsDto `json:"attendance"`
	Salary            PayrollSalaryBreakdownDto `json:"salary"`
}

type PayrollTotalsDto struct {
	EmployeeCount             int     `json:"employeeCount"`
	TotalPresentDays          int     `json:"totalPresentDays"`
	TotalLateDays             int     `json:"totalLateDays"`
	TotalHalfDays             int     `json:"totalHalfDays"`
	TotalRemoteDays           int     `json:"totalRemoteDays"`
	TotalPaidLeaveDays        float64 `json:"totalPaidLeaveDays"`
	TotalUnpaidLeaveDays      float64 `json:"totalUnpaidLeaveDays"`
	TotalAbsentDays           int     `json:"totalAbsentDays"`
	TotalWorkHours            float64 `json:"totalWorkHours"`
	TotalLateMinutes          int     `json:"totalLateMinutes"`
	TotalUndertimeMinutes     int     `json:"totalUndertimeMinutes"`
	TotalOvertimeHours        float64 `json:"totalOvertimeHours"`
	TotalBaseSalary           int64   `json:"totalBaseSalary"`
	TotalAllowances           int64   `json:"totalAllowances"`
	TotalOvertimePay          int64   `json:"totalOvertimePay"`
	TotalClaimsReimbursement  int64   `json:"totalClaimsReimbursement"`
	TotalGrossEarnings        int64   `json:"totalGrossEarnings"`
	TotalLateDeduction        int64   `json:"totalLateDeduction"`
	TotalUndertimeDeduction   int64   `json:"totalUndertimeDeduction"`
	TotalAbsentDeduction      int64   `json:"totalAbsentDeduction"`
	TotalUnpaidLeaveDeduction int64   `json:"totalUnpaidLeaveDeduction"`
	TotalAttendanceDeduction  int64   `json:"totalAttendanceDeduction"`
	TotalSsbEmployee          int64   `json:"totalSsbEmployee"`
	TotalSsbEmployer          int64   `json:"totalSsbEmployer"`
	TotalIncomeTax            int64   `json:"totalIncomeTax"`
	TotalLoanInstallment      int64   `json:"totalLoanInstallment"`
	TotalDeductions           int64   `json:"totalDeductions"`
	TotalNetPay               int64   `json:"totalNetPay"`
}

type PayrollPreviewDto struct {
	Month       string                      `json:"month"`
	StartDate   string                      `json:"startDate"`
	EndDate     string                      `json:"endDate"`
	DaysInMonth int                         `json:"daysInMonth"`
	Currency    string                      `json:"currency"`
	Config      PayrollCalcConfigDto        `json:"config"`
	Totals      PayrollTotalsDto            `json:"totals"`
	Employees   []PayrollEmployeePreviewDto `json:"employees"`
}

type PreviewPayrollRunBody struct {
	Month              string   `json:"month,omitempty" doc:"Target YYYY-MM month (defaults to current org month)"`
	BranchID           string   `json:"branchId,omitempty"`
	DepartmentID       string   `json:"departmentId,omitempty"`
	Search             string   `json:"search,omitempty"`
	TaxRatePct         *float64 `json:"taxRatePct,omitempty" doc:"Flat withholding tax percentage (0-50, default 0)"`
	SsbEmployeeRatePct *float64 `json:"ssbEmployeeRatePct,omitempty" doc:"Myanmar SSB employee contribution % (default 2)"`
	SsbEmployerRatePct *float64 `json:"ssbEmployerRatePct,omitempty" doc:"Myanmar SSB employer contribution % (default 3)"`
	SsbCap             *float64 `json:"ssbCap,omitempty" doc:"Myanmar SSB monthly wage ceiling in MMK (default 300000)"`
}

type PreviewPayrollRunInput struct {
	Body PreviewPayrollRunBody
}

type PreviewPayrollRunOutput struct {
	Body httpx.Response[PayrollPreviewDto]
}

type PayRunDto struct {
	ID               string  `json:"id"`
	OrgID            string  `json:"orgId"`
	Month            int     `json:"month"`
	Year             int     `json:"year"`
	MonthName        string  `json:"monthName"`
	CutoffDate       string  `json:"cutoffDate"`
	PayDate          string  `json:"payDate"`
	TotalGross       float64 `json:"totalGross"`
	TotalDeductions  float64 `json:"totalDeductions"`
	TotalNet         float64 `json:"totalNet"`
	TotalSsbEmployer float64 `json:"totalSsbEmployer"`
	TotalSsbEmployee float64 `json:"totalSsbEmployee"`
	TotalTax         float64 `json:"totalTax"`
	Status           string  `json:"status"`
	ApprovedBy       *string `json:"approvedBy"`
	EmployeeCount    int     `json:"employeeCount"`
	CreatedAt        string  `json:"createdAt"`
	UpdatedAt        string  `json:"updatedAt"`
}

type ListPayRunsInput struct {
	Year   int    `query:"year" default:"0" doc:"Optional year filter (e.g. 2026)"`
	Status string `query:"status" doc:"Optional status filter: draft, approved, disbursed"`
	Limit  int    `query:"limit" default:"24" minimum:"1" maximum:"100"`
	Offset int    `query:"offset" default:"0" minimum:"0"`
}

type ListPayRunsOutput struct {
	Body httpx.PageResponse[PayRunDto]
}

type FinalizePayRunBody struct {
	Month              string   `json:"month,omitempty" doc:"Target YYYY-MM month"`
	PayDate            string   `json:"payDate,omitempty" doc:"Scheduled disbursement YYYY-MM-DD (defaults to last day of month)"`
	CutoffDate         string   `json:"cutoffDate,omitempty" doc:"Attendance cutoff YYYY-MM-DD (defaults to last day of month)"`
	Status             string   `json:"status,omitempty" doc:"draft, approved, or disbursed (default approved)"`
	TaxRatePct         *float64 `json:"taxRatePct,omitempty"`
	SsbEmployeeRatePct *float64 `json:"ssbEmployeeRatePct,omitempty"`
	SsbEmployerRatePct *float64 `json:"ssbEmployerRatePct,omitempty"`
	SsbCap             *float64 `json:"ssbCap,omitempty"`
}

type FinalizePayRunInput struct {
	Body FinalizePayRunBody
}

type FinalizePayRunOutput struct {
	Body httpx.Response[PayRunDto]
}

type PayslipSummaryDto struct {
	ID              string  `json:"id"`
	PayRunID        *string `json:"payRunId,omitempty"`
	UserID          string  `json:"userId"`
	Month           int     `json:"month"`
	Year            int     `json:"year"`
	MonthName       string  `json:"monthName"`
	PayDate         string  `json:"payDate"`
	GrossEarnings   float64 `json:"grossEarnings"`
	TotalDeductions float64 `json:"totalDeductions"`
	NetPay          float64 `json:"netPay"`
	Currency        string  `json:"currency"`
	Status          string  `json:"status"`
}

type ListMyPayslipsInput struct {
	Year   int `query:"year" default:"0"`
	Limit  int `query:"limit" default:"24" minimum:"1" maximum:"100"`
	Offset int `query:"offset" default:"0" minimum:"0"`
}

type ListMyPayslipsOutput struct {
	Body httpx.PageResponse[PayslipSummaryDto]
}

type PayslipLineItemDto struct {
	Name     string  `json:"name"`
	Amount   float64 `json:"amount"`
	Category string  `json:"category" doc:"Earning or Deduction"`
}

type PayslipDetailDto struct {
	ID                string               `json:"id"`
	PayRunID          *string              `json:"payRunId,omitempty"`
	UserID            string               `json:"userId"`
	EmployeeName      string               `json:"employeeName"`
	EmployeeCode      string               `json:"employeeCode"`
	DepartmentName    string               `json:"departmentName"`
	Designation       string               `json:"designation"`
	Month             int                  `json:"month"`
	Year              int                  `json:"year"`
	MonthName         string               `json:"monthName"`
	PayDate           string               `json:"payDate"`
	GrossEarnings     float64              `json:"grossEarnings"`
	TotalDeductions   float64              `json:"totalDeductions"`
	NetPay            float64              `json:"netPay"`
	Currency          string               `json:"currency"`
	Status            string               `json:"status"`
	Earnings          []PayslipLineItemDto `json:"earnings"`
	Deductions        []PayslipLineItemDto `json:"deductions"`
	BankName          string               `json:"bankName"`
	BankAccountMasked string               `json:"bankAccountMasked"`
	TaxNumberMasked   string               `json:"taxNumberMasked"`
	DownloadURL       *string              `json:"downloadUrl,omitempty"`
}

type GetPayslipDetailInput struct {
	ID string `path:"id" format:"uuid"`
}

type GetPayslipDetailOutput struct {
	Body httpx.Response[PayslipDetailDto]
}
