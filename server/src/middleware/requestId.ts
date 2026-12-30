import { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import { runWithTimeoutTracking } from '../utils/fetchWithTimeout.js';

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const existingId = req.headers['x-request-id'];
  const requestId =
    typeof existingId === 'string' && existingId.trim().length > 0
      ? existingId
      : crypto.randomUUID();

  req.id = requestId;
  req.startTime = Date.now();
  res.setHeader('X-Request-Id', requestId);

  runWithTimeoutTracking(() => next());
}
