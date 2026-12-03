/**
 * Chaos injection for validating alerts before a real incident.
 *
 * This is deliberately small and admin-only. It lets an operator ask the
 * service to behave badly for a bounded window so that the alert rules can be
 * proven to fire, without waiting for the pizza factory to inject chaos:
 *
 *   curl -X POST .../api/chaos \
 *        -H "Authorization: Bearer $ADMIN_TOKEN" \
 *        -H 'Content-Type: application/json' \
 *        -d '{"latencyMs": 1500, "failRate": 0.4, "durationMinutes": 5}'
 *
 * The state always expires, so a forgotten test can never leave production in a
 * broken state. Nothing here is used to resolve a real incident; it only exists
 * to exercise the alerting path.
 */

const express = require('express');
const { Role } = require('./database/database.js');
const { authRouter } = require('./routes/authRouter.js');
const { StatusCodeError } = require('./endpointHelper.js');
const logger = require('./logger.js');

const MAX_DURATION_MINUTES = 30;
const MAX_LATENCY_MS = 60_000;

const state = {
  latencyMs: 0,
  failRate: 0,
  expiresAt: 0,
  reason: '',
};

function active() {
  return Date.now() < state.expiresAt;
}

function snapshot() {
  const isActive = active();
  return {
    active: isActive,
    latencyMs: isActive ? state.latencyMs : 0,
    failRate: isActive ? state.failRate : 0,
    expiresAt: isActive ? new Date(state.expiresAt).toISOString() : null,
    remainingSeconds: isActive ? Math.ceil((state.expiresAt - Date.now()) / 1000) : 0,
    reason: isActive ? state.reason : '',
  };
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, number));
}

/**
 * Global middleware. Runs after logging and metrics are attached so injected
 * failures are recorded exactly like real ones.
 */
function chaosMiddleware(req, res, next) {
  if (!active() || (req.originalUrl || '').startsWith('/api/chaos')) {
    return next();
  }

  const respond = () => {
    if (state.failRate > 0 && Math.random() < state.failRate) {
      res.status(503).send({ message: 'chaos injected failure' });
      return;
    }
    next();
  };

  if (state.latencyMs > 0) {
    const timer = setTimeout(respond, state.latencyMs);
    timer.unref?.();
    return;
  }

  respond();
}

function requireAdmin(req) {
  if (!req.user || !req.user.isRole(Role.Admin)) {
    throw new StatusCodeError('admin access required', 403);
  }
}

const chaosRouter = express.Router();

chaosRouter.docs = [
  {
    method: 'GET',
    path: '/api/chaos',
    requiresAuth: true,
    description: 'Inspect the chaos injection state (admin only)',
  },
  {
    method: 'POST',
    path: '/api/chaos',
    requiresAuth: true,
    description: 'Inject latency and/or failures for a bounded window (admin only)',
    example: `curl -X POST localhost:3000/api/chaos -H 'Content-Type: application/json' -d '{"latencyMs":1500,"failRate":0.4,"durationMinutes":5}' -H 'Authorization: Bearer tttttt'`,
  },
  {
    method: 'DELETE',
    path: '/api/chaos',
    requiresAuth: true,
    description: 'End chaos injection immediately (admin only)',
  },
];

chaosRouter.get('/', authRouter.authenticateToken, (req, res) => {
  requireAdmin(req);
  res.send(snapshot());
});

chaosRouter.post('/', authRouter.authenticateToken, (req, res) => {
  requireAdmin(req);

  const body = req.body || {};
  const durationMinutes = clampNumber(body.durationMinutes, 1, MAX_DURATION_MINUTES, 10);

  state.latencyMs = Math.round(clampNumber(body.latencyMs, 0, MAX_LATENCY_MS, 0));
  state.failRate = clampNumber(body.failRate, 0, 1, 0);
  state.expiresAt = Date.now() + durationMinutes * 60_000;
  state.reason = String(body.reason || 'alert validation').slice(0, 200);

  if (state.latencyMs === 0 && state.failRate === 0) {
    state.expiresAt = 0;
    throw new StatusCodeError('set latencyMs or failRate to inject chaos', 400);
  }

  logger.log('warn', 'chaos', {
    action: 'start',
    latencyMs: state.latencyMs,
    failRate: state.failRate,
    durationMinutes,
    reason: state.reason,
    requestedBy: req.user.email,
  });

  res.status(201).send(snapshot());
});

chaosRouter.delete('/', authRouter.authenticateToken, (req, res) => {
  requireAdmin(req);

  logger.log('warn', 'chaos', {
    action: 'stop',
    requestedBy: req.user.email,
    previous: snapshot(),
  });

  state.latencyMs = 0;
  state.failRate = 0;
  state.expiresAt = 0;
  state.reason = '';

  res.send(snapshot());
});

module.exports = { chaosRouter, chaosMiddleware, chaosState: state, snapshot };
