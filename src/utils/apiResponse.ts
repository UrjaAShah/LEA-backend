import type { ApiResponse, ApiError } from '../types/api';

export const success = <T>(data: T): ApiResponse<T> => ({ success: true, data });

export const failure = (code: string, message: string, details?: unknown): ApiResponse => ({
  success: false,
  error: { code, message, details } as ApiError,
});
