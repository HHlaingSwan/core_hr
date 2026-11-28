import { apiClient } from './client';
import {
  AttendanceRecordDto,
  AttendanceSummaryDto,
  CheckInRequestDto,
  CheckOutRequestDto,
  CheckInPromptResponseDto,
  OfficeLocationDto,
} from '../types';

export const attendanceApi = {
  // Fetch active company branches / office locations for GPS geofencing
  getBranches: async (): Promise<OfficeLocationDto[]> => {
    const response = await apiClient.get<OfficeLocationDto[]>('/attendance/branches');
    return response.data;
  },

  getSummary: async (): Promise<AttendanceSummaryDto> => {
    const response = await apiClient.get<AttendanceSummaryDto>('/attendance/summary');
    return response.data;
  },

  getHistory: async (month?: number, year?: number): Promise<AttendanceRecordDto[]> => {
    const response = await apiClient.get<AttendanceRecordDto[]>('/attendance/history', {
      params: { month, year },
    });
    return response.data;
  },

  checkIn: async (
    req: CheckInRequestDto
  ): Promise<AttendanceRecordDto | CheckInPromptResponseDto> => {
    const response = await apiClient.post<AttendanceRecordDto | CheckInPromptResponseDto>(
      '/attendance/check-in',
      req
    );
    return response.data;
  },

  checkOut: async (
    req: CheckOutRequestDto
  ): Promise<AttendanceRecordDto | CheckInPromptResponseDto> => {
    const response = await apiClient.post<AttendanceRecordDto | CheckInPromptResponseDto>(
      '/attendance/check-out',
      req
    );
    return response.data;
  },

  getOutsitePending: async (): Promise<
    Array<{
      id: string;
      userId: string;
      employeeName: string;
      employeeCode: string;
      departmentName: string;
      date: string;
      clockInTime: string | null;
      clockOutTime: string | null;
      latitude: string | null;
      longitude: string | null;
      locationName: string | null;
      note: string | null;
      approvalStatus: string;
    }>
  > => {
    const response = await apiClient.get('/attendance/outsite/pending');
    return response.data;
  },

  reviewOutsite: async (id: string, status: 'approved' | 'rejected', comment?: string) => {
    const response = await apiClient.put(`/attendance/outsite/${id}/review`, { status, comment });
    return response.data;
  },
};
