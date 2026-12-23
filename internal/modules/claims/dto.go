package claims

import (
	"github.com/HHlaingSwan/core_hr/internal/platform/httpx"
)

type ClaimDto struct {
	ID           string  `json:"id"`
	OrgID        *string `json:"orgId,omitempty"`
	UserID       string  `json:"userId"`
	EmployeeName string  `json:"employeeName"`
	EmployeeCode string  `json:"employeeCode"`
	Department   string  `json:"department"`
	Title        string  `json:"title"`
	Category     string  `json:"category"`
	Amount       float64 `json:"amount"`
	Currency     string  `json:"currency"`
	ExpenseDate  string  `json:"expenseDate"`
	ReceiptURL   *string `json:"receiptUrl"`
	Status       string  `json:"status"`
	Notes        *string `json:"notes"`
	CreatedAt    string  `json:"createdAt"`
}

type ListMyClaimsInput struct {
	Status string `query:"status" doc:"Optional filter: Submitted, Approved, Rejected, Reimbursed"`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"100"`
	Offset int    `query:"offset" default:"0" minimum:"0"`
}

type ListOrgClaimsInput struct {
	Status string `query:"status" doc:"Optional filter: Submitted, Approved, Rejected, Reimbursed"`
	UserID string `query:"userId" doc:"Optional filter by employee UUID"`
	Search string `query:"search" doc:"Optional search across employee name, code, or claim title"`
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"100"`
	Offset int    `query:"offset" default:"0" minimum:"0"`
}

type ListClaimsOutput struct {
	Body httpx.PageResponse[ClaimDto]
}

type CreateClaimBody struct {
	Title       string  `json:"title" minLength:"2" maxLength:"200" doc:"Expense claim title"`
	Category    string  `json:"category" minLength:"2" maxLength:"80" doc:"Claim category (e.g. Transport, Meals, Medical, Equipment)"`
	Amount      float64 `json:"amount" minimum:"0.01" doc:"Claim amount in MMK"`
	ExpenseDate string  `json:"expenseDate" doc:"Expense date (YYYY-MM-DD)"`
	ReceiptURL  *string `json:"receiptUrl,omitempty" doc:"Uploaded receipt URL from /api/v1/uploads/presign"`
	Notes       *string `json:"notes,omitempty" maxLength:"1000"`
}

type CreateClaimInput struct {
	Body CreateClaimBody
}

type SingleClaimOutput struct {
	Body httpx.Response[ClaimDto]
}

type ReviewClaimBody struct {
	Action string  `json:"action,omitempty" doc:"Review action: approve, reject, or reimburse"`
	Status string  `json:"status,omitempty" doc:"Target status alias: Approved, Rejected, or Reimbursed"`
	Notes  *string `json:"notes,omitempty" maxLength:"1000" doc:"Reviewer comment or rejection reason"`
}

type ReviewClaimInput struct {
	ID   string `path:"id" format:"uuid"`
	Body ReviewClaimBody
}
