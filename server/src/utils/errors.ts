/**
 * Structured Application Errors
 */

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;
  public readonly isOperational: boolean;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = true;
    Object.setPrototypeOf(this, new.target.prototype);
    Error.captureStackTrace(this, this.constructor);
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Bad Request', details?: unknown) {
    super(400, 'BAD_REQUEST', message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required', details?: unknown) {
    super(401, 'UNAUTHORIZED', message, details);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Access forbidden: insufficient permissions', details?: unknown) {
    super(403, 'FORBIDDEN', message, details);
  }
}

/** 403 with its own code: the password was right, the code from the authenticator app is still missing. */
export class SecondStepRequiredError extends AppError {
  constructor() {
    super(403, 'SECOND_STEP_REQUIRED', 'Please enter the code from your authenticator app.');
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', details?: unknown) {
    super(404, 'NOT_FOUND', message, details);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Resource conflict', details?: unknown) {
    super(409, 'CONFLICT', message, details);
  }
}

/** 409 with its own code: the same form (clientRequestId) was already sent with different contents. Carries no data. */
export class RequestAlreadySentError extends AppError {
  constructor(message = 'This form was already sent. Please reload the page and try again.') {
    super(409, 'REQUEST_ALREADY_SENT', message);
  }
}

/** 409 with its own code: the price was saved by someone else since the editor loaded it. */
export class PriceChangedError extends AppError {
  constructor(message = 'Someone changed this price. Reload to see it.') {
    super(409, 'PRICE_CHANGED', message);
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Request validation failed', details?: unknown) {
    super(422, 'VALIDATION_ERROR', message, details);
  }
}

/** 504: the database or file storage gave no answer in time. A write may still have been saved, so it never says "not saved". */
export class TimeoutError extends AppError {
  constructor(isWrite: boolean) {
    super(504, 'TIMEOUT', isWrite
      ? 'This took too long. Reload to check whether it was saved.'
      : 'The server took too long. Please try again.');
  }
}

export class InternalServerError extends AppError {
  constructor(message = 'Internal server error', details?: unknown) {
    super(500, 'INTERNAL_SERVER_ERROR', message, details);
  }
}
