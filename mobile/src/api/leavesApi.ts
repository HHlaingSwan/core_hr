import { apiClient } from './client';
import {
  CreateLeaveRequestDto,
  LeaveBalanceDto,
  LeaveRequestDto,
  ReviewLeaveRequestDto,
} from '../types';

export const leavesApi = {
  getBalances: async (): Promise<LeaveBalanceDto[]> => {
    const response = await apiClient.get<LeaveBalanceDto[]>('/leaves/balances');
    return response.data;
  },

  getMyRequests: async (): Promise<LeaveRequestDto[]> => {
    const response = await apiClient.get<LeaveRequestDto[]>('/leaves/my-requests');
    return response.data;
  },

  getPendingApprovals: async (): Promise<LeaveRequestDto[]> => {
    const response = await apiClient.get<LeaveRequestDto[]>('/leaves/pending-approvals');
    return response.data;
  },

  createRequest: async (dto: CreateLeaveRequestDto): Promise<LeaveRequestDto> => {
    const response = await apiClient.post<LeaveRequestDto>('/leaves', dto);
    return response.data;
  },

  reviewRequest: async (dto: ReviewLeaveRequestDto): Promise<LeaveRequestDto> => {
    const response = await apiClient.put<LeaveRequestDto>(`/leaves/${dto.id}/review`, {
      action: dto.action,
      comment: dto.comment,
      version: dto.version,
    });
    return response.data;
  },
};
