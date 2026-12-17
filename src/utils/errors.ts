export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;
  public readonly isOperational: boolean;

  constructor(
    message: string,
    statusCode = 500,
    code = "INTERNAL_ERROR",
    details?: unknown,
    isOperational = true
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = isOperational;
    Object.setPrototypeOf(this, new.target.prototype);
    Error.captureStackTrace?.(this, this.constructor);
  }
}

export class ValidationError extends AppError {
  constructor(
    message = "Validation failed",
    details?: unknown,
    code = "VALIDATION_ERROR"
  ) {
    super(message, 400, code, details, true);
  }
}

export class UnauthorizedError extends AppError {
  constructor(
    message = "Authentication required",
    details?: unknown,
    code = "UNAUTHORIZED"
  ) {
    super(message, 401, code, details, true);
  }
}

export class ForbiddenError extends AppError {
  constructor(
    message = "Access forbidden",
    details?: unknown,
    code = "FORBIDDEN"
  ) {
    super(message, 403, code, details, true);
  }
}

export class NotFoundError extends AppError {
  constructor(
    message = "Resource not found",
    details?: unknown,
    code = "NOT_FOUND"
  ) {
    super(message, 404, code, details, true);
  }
}

export class ConflictError extends AppError {
  constructor(
    message = "Resource conflict",
    details?: unknown,
    code = "CONFLICT"
  ) {
    super(message, 409, code, details, true);
  }
}
