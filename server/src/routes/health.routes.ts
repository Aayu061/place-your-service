import { Router } from 'express';
import { healthController } from '../controllers/health.controller.js';
import { healthAlertsService } from '../services/healthAlerts.service.js';

const router = Router();

/**
 * @route   GET /api/v1/health
 * @desc    Liveness check: validates that the API process is alive and healthy
 * @access  Public
 */
router.get('/', (req, res) => healthController.getHealth(req, res));

/**
 * @route   GET /api/v1/health/ready
 * @desc    Readiness check: validates backing dependencies (Supabase PostgreSQL)
 * @access  Public
 */
router.get('/ready', (req, res, next) => healthController.getReadiness(req, res, next));

/**
 * @route   GET /api/v1/health/alerts
 * @desc    200 { ok: true }, or 503 with the names of the alerts (read by .github/workflows/keepalive.yml)
 * @access  Public: never add a route, a count or a text to this answer
 */
router.get('/alerts', async (_req, res) => {
  const { ok, alerts } = await healthAlertsService.current();
  res.set('Cache-Control', 'no-store').status(ok ? 200 : 503).json(ok ? { ok } : { ok, alerts });
});

export default router;
