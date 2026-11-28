export type UserRole = 'Employee' | 'Manager' | 'Admin';

export interface UserEmergencyContact {
  name: string;
  relationship: string;
  phone: string;
}

export interface UserPayrollInfo {
  bankName: string;
  accountLast4: string;
  paySchedule: string;
  taxFilingStatus: string;
}

export interface UserDto {
  id: string;
  employeeCode: string;
  fullName: string;
  email: string;
  phone: string;
  avatarUrl?: string;
  role: UserRole;
  department: string;
  designation: string;
  permissions?: string[];
  mustChangePassword?: boolean;
  tempPassword?: string;
  organizationId?: string;
  joinDate: string;
  probationEndDate?: string;
  reportingManagerName?: string;
  workLocation?: string;
  workSchedule?: string;
  employmentType?: string;
  employmentStatus?: string;
  nrcNumber?: string;
  ssbNumber?: string;
  dateOfBirth?: string;
  gender?: string;
  maritalStatus?: string;
  personalEmail?: string;
  currentAddress?: string;
  emergencyContactName?: string;
  emergencyContactRelationship?: string;
  emergencyContactPhone?: string;
  bankName?: string;
  bankAccountHolderName?: string;
  bankAccountNumber?: string;
  baseSalary?: string;
  allowances?: string;
  allowanceBreakdown?: { transport?: number; meal?: number; other?: number };
  emergencyContact?: UserEmergencyContact;
  payrollInfo?: UserPayrollInfo;
}

export interface LoginRequestDto {
  email: string;
  password?: string;
  isBiometric?: boolean;
}

export interface AuthResponseDto {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: UserDto;
}
