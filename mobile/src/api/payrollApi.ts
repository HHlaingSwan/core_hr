import { PayslipDetailDto, PayslipSummaryDto } from '../types';

const SAMPLE_PAYSLIPS: PayslipDetailDto[] = [
  {
    id: "ps-2026-10",
    month: 10,
    year: 2026,
    monthName: "October 2026",
    payDate: "2026-10-31",
    grossEarnings: 3000000,
    totalDeductions: 150000,
    netPay: 2850000,
    currency: "MMK",
    status: "Paid",
    bankName: "KBZ Bank",
    bankAccountMasked: "•••• •••• •••• 9241",
    taxNumberMasked: "SSB-••••••",
    earnings: [
      { name: "Basic Salary", amount: 2200000, category: "Earning" },
      { name: "Housing & Living Allowance", amount: 300000, category: "Earning" },
      { name: "Transport & Commute Allowance", amount: 150000, category: "Earning" },
      { name: "Meal & Daily Subsistence", amount: 100000, category: "Earning" },
      { name: "Performance Project Bonus", amount: 150000, category: "Earning" },
      { name: "Overtime Compensation", amount: 100000, category: "Earning" },
    ],
    deductions: [
      { name: "Late Check-in Fine", amount: 30000, category: "Deduction" },
      { name: "Unpaid Leave Cut-off", amount: 70000, category: "Deduction" },
      { name: "Social Security (SSB) & Tax", amount: 50000, category: "Deduction" },
    ],
  },
  {
    id: "ps-2026-09",
    month: 9,
    year: 2026,
    monthName: "September 2026",
    payDate: "2026-09-30",
    grossEarnings: 2850000,
    totalDeductions: 120000,
    netPay: 2730000,
    currency: "MMK",
    status: "Paid",
    bankName: "KBZ Bank",
    bankAccountMasked: "•••• •••• •••• 9241",
    earnings: [
      { name: "Basic Salary", amount: 2200000, category: "Earning" },
      { name: "Housing Allowance", amount: 300000, category: "Earning" },
      { name: "Transport Allowance", amount: 150000, category: "Earning" },
      { name: "Meal Allowance", amount: 100000, category: "Earning" },
      { name: "Overtime Compensation", amount: 100000, category: "Earning" },
    ],
    deductions: [
      { name: "Social Security (SSB)", amount: 50000, category: "Deduction" },
      { name: "Income Tax", amount: 70000, category: "Deduction" },
    ],
  },
];

export const payrollApi = {
  getPayslips: async (): Promise<PayslipSummaryDto[]> => {
    await new Promise((r) => setTimeout(r, 200));
    return SAMPLE_PAYSLIPS.map(({ earnings, deductions, ...summary }) => summary);
  },

  getPayslipDetail: async (id: string): Promise<PayslipDetailDto> => {
    await new Promise((r) => setTimeout(r, 200));
    const found = SAMPLE_PAYSLIPS.find((p) => p.id === id);
    if (!found) throw new Error('Payslip not found');
    return found;
  },
};
