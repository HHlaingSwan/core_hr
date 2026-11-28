import { apiClient } from './client';

export interface EmployeeDto {
  id: string;
  employeeCode: string;
  name: string;
  email: string;
  phone?: string;
  avatarUrl?: string;
  role: string;
  departmentId?: string;
  departmentName?: string;
  branchId?: string;
  branchName?: string;
  designation?: string;
  managerId?: string;
  managerName?: string;
  employmentType?: string;
  startDate?: string;
  nrcNumber?: string;
  ssbNumber?: string;
  active: boolean;
}

export interface EmployeesResponseDto {
  count: number;
  employees: EmployeeDto[];
}

export const employeesApi = {
  getDirectory: async (params?: {
    search?: string;
    departmentId?: string;
    branchId?: string;
    role?: string;
    scope?: string;
  }): Promise<EmployeesResponseDto> => {
    const response = await apiClient.get<EmployeesResponseDto>('/employees', {
      params: { scope: 'directory', ...params },
    });
    return response.data;
  },
};
