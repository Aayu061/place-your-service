import { Request, Response, NextFunction } from 'express';
import { authService } from '../services/auth.service.js';
import { sendError, sendSuccess } from '../utils/apiResponse.js';
import { logActivity } from '../services/audit.service.js';
import { SignInCheckUnavailableError } from '../services/signInLimits.service.js';

export class AuthController {
  public async getMe(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = await authService.getCurrentUser(req.user!.profileId);
      sendSuccess(res, { user });
    } catch (err) {
      next(err);
    }
  }

  public async login(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await authService.login(req.body, req.ip);
      sendSuccess(res, result);
    } catch (err) {
      // Answered here: the error handler would store the visitor's address in a crash record.
      if (err instanceof SignInCheckUnavailableError) {
        sendError(res, err.statusCode, err.code, err.message);
        return;
      }
      next(err);
    }
  }


  public async logout(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (req.user) {
        await logActivity({
          actorProfileId: req.user.profileId,
          action: 'USER_LOGOUT',
          entityType: 'session',
          entityId: req.user.userId,
          ipAddress: req.ip,
        });
      }
      sendSuccess(res, { message: 'Logged out successfully' });
    } catch (err) {
      next(err);
    }
  }
}

export const authController = new AuthController();
