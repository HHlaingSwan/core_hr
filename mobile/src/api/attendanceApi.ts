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
};
