import { apiClient } from './client';
import { PayslipDetailDto, PayslipSummaryDto } from '../types';
import { mockPayslips } from './mockData';

export const payrollApi = {
  getPayslips: async (): Promise<PayslipSummaryDto[]> => {
    // Payslips are processed and managed via the Web Admin Dashboard.
    // Kept on mockData for mobile ESS preview as requested.
    await new Promise((r) => setTimeout(r, 300));
    return mockPayslips.map(({ earnings, deductions, ...summary }) => summary);
  },

  getPayslipDetail: async (id: string): Promise<PayslipDetailDto> => {
    await new Promise((r) => setTimeout(r, 300));
    const found = mockPayslips.find((p) => p.id === id);
    if (!found) throw new Error('Payslip not found');
    return found;
  },
};
