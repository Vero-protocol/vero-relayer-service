const crypto = require('crypto');
const express = require('express');
const { verifySignature } = require('./src/middleware/auth');
const { verifyJwtBearer } = require('./src/middleware/jwt-auth');
const {
  buildGitHubPullRequestEventPayload,
  buildMetadataFromRequest,
  closeEventQueue,
  enqueueEvent,
  validateRedisConfig
} = require('./src/queue');
const { storeRawEvent, fetchRawEvent } = require('./src/queue/raw-event-store');
const { registerMetrics } = require('./src/metrics/metrics');
const { enforceIdempotency, closeRedisClient: closeIdempotencyRedis } = require('./src/middleware/idempotency');
const { logger } = require('./src/logger');
const { startConfigPoller, stopConfigPoller, getConfigSyncHealth } = require('./src/services/config-poller');
const {
  publicRateLimiter,
  authenticatedRateLimiter,
  closeRedisClient: closeRateLimitRedis,
} = require('./src/middleware/rateLimit');
const { runMigrations } = require('./src/db/run-migrations');
const { healthCheck: dbHealthCheck, getPoolMetrics, shutdown: shutdownDbPool } = require('./src/db/client');
const { sendError } = require('./src/utils/http-errors');

function createApp(options = {}) {
  const enqueueEventJob = options.enqueueEventJob || enqueueEvent;
  const storeRawEventFn = options.storeRawEvent || storeRawEvent;
  const fetchRawEventFn = options.fetchRawEvent || fetchRawEvent;
  const idempotencyMiddleware = options.idempotencyMiddleware || enforceIdempotency;
  const dbHealthCheckFn = options.dbHealthCheck || dbHealthCheck;
  const getPoolMetricsFn = options.getPoolMetrics || getPoolMetrics;
  const getConfigSyncHealthFn = options.getConfigSyncHealth || getConfigSyncHealth;
  const app = express();

  // Trust the first proxy hop so X-Forwarded-For is used to resolve the real
  // client IP — required for accurate per-IP rate limiting behind a load balancer.
  app.set('trust proxy', 1);

  app.use(express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    }
  }));

  registerMetrics(app, { authMiddleware: verifyJwtBearer });

  app.get('/health', async (req, res) => {
    try {
      const dbHealth = await dbHealthCheckFn();
      const poolMetrics = getPoolMetricsFn();
      const configSync = getConfigSyncHealthFn();
      const database = dbHealth.healthy
        ? {
            healthy: true,
            latencyMs: dbHealth.latencyMs,
            pool: poolMetrics,
          }
        : {
            healthy: false,
            error: dbHealth.error,
            pool: poolMetrics,
          };

      if (dbHealth.healthy && configSync.healthy) {
        return res.status(200).json({
          status: 'OK',
          timestamp: new Date().toISOString(),
          database,
          configSync,
        });
      } else {
        return res.status(503).json({
          status: 'DEGRADED',
          timestamp: new Date().toISOString(),
          database,
          configSync,
        });
      }
    } catch (error) {
      logger.error({ error: error.message }, '[health] Health check failed');
      return res.status(503).json({
        status: 'ERROR',
        timestamp: new Date().toISOString(),
        error: error.message,
      });
    }
  });

  // The public limiter classifies once and skips verified requests; the auth
  // limiter has the inverse skip rule. Enforcement remains after both so
  // invalid attempts consume public quota before rejection.
  app.post('/github-webhook', publicRateLimiter, authenticatedRateLimiter, verifySignature, idempotencyMiddleware, async (req, res) => {
    const { action, pull_request: pr } = req.body;
    if (action !== 'closed' || !pr?.merged) {
      return res.status(200).json({ skipped: true });
    }

    const hasLabel = pr.labels?.some(label => label.name === 'wave-contribution');
    if (!hasLabel) {
      return res.status(200).json({ skipped: true, reason: 'no wave-contribution label' });
    }

    try {
      const metadata = buildMetadataFromRequest(req);
      await storeRawEventFn(req.body, metadata);
      const eventPayload = buildGitHubPullRequestEventPayload(req.body, metadata);
      const job = await enqueueEventJob(eventPayload);
      logger.info({ pr: pr.number, eventType: eventPayload.eventType, jobId: job.id }, '[webhook] queued PR event');
      return res.status(202).json({ ok: true, pr: pr.number, queued: true, jobId: job.id });
    } catch (error) {
      logger.error({ pr: pr.number, error: error.message }, '[webhook] failed to enqueue PR');
      return sendError(res, 500, 'ENQUEUE_FAILED', 'failed to enqueue event');
    }
  });

  app.post('/internal/webhooks/replay', verifyJwtBearer, async (req, res) => {
    const { idempotencyKey } = req.body;

    if (!idempotencyKey || typeof idempotencyKey !== 'string') {
      return sendError(res, 400, 'MISSING_IDEMPOTENCY_KEY', 'idempotencyKey is required');
    }

    try {
      const stored = await fetchRawEventFn(idempotencyKey);

      if (!stored) {
        return sendError(res, 404, 'NOT_FOUND', 'raw event not found');
      }

      const eventPayload = buildGitHubPullRequestEventPayload(stored.rawEvent, stored.metadata);
      const job = await enqueueEventJob(eventPayload, { jobId: `replay-${crypto.createHash('sha256').update(idempotencyKey).digest('hex')}` });

      logger.info({ idempotencyKey, queueJobId: job.id }, '[webhook] replayed raw event');
      return res.status(202).json({ ok: true, replayed: true, jobId: job.id });
    } catch (error) {
      logger.error({ idempotencyKey, error: error.message }, '[webhook] failed to replay raw event');
      return sendError(res, 500, 'REPLAY_FAILED', 'failed to replay raw event');
    }
  });

  return app;
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;

function closeHttpServer(server) {
  return new Promise((resolve, reject) => {
    if (!server || !server.listening) {
      resolve();
      return;
    }

    server.close(err => {
      if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
        reject(err);
        return;
      }
      resolve();
    });

    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
  });
}

function createGracefulShutdown(server, options = {}) {
  const stopPoller = options.stopConfigPoller || stopConfigPoller;
  const closeQueue = options.closeEventQueue || closeEventQueue;
  const closeIdempotency = options.closeIdempotencyRedis || closeIdempotencyRedis;
  const closeRateLimit = options.closeRateLimitRedis || closeRateLimitRedis;
  const closeDbPool = options.shutdownDbPool || shutdownDbPool;
  const log = options.logger || logger;
  const exit = options.exit || process.exit;
  const parsedTimeout = Number.parseInt(process.env.SHUTDOWN_TIMEOUT_MS || '', 10);
  const timeoutMs = options.timeoutMs !== undefined
    ? options.timeoutMs
    : (Number.isInteger(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_SHUTDOWN_TIMEOUT_MS);

  let closing = false;
  let shutdownPromise = null;

  return function shutdown(signal) {
    if (closing) {
      return shutdownPromise;
    }

    closing = true;
    log.info({ signal }, '[server] Shutdown initiated');

    const forceExitTimer = setTimeout(() => {
      log.error({ signal, timeoutMs }, '[server] Graceful shutdown timed out; forcing exit');
      exit(1);
    }, timeoutMs);
    if (typeof forceExitTimer.unref === 'function') {
      forceExitTimer.unref();
    }

    shutdownPromise = (async () => {
      try {
        await closeHttpServer(server);
        stopPoller();
        await Promise.all([
          closeQueue(),
          closeIdempotency(),
          closeRateLimit(),
          closeDbPool(),
        ]);
        clearTimeout(forceExitTimer);
        log.info({ signal }, '[server] Shutdown complete');
        exit(0);
      } catch (error) {
        clearTimeout(forceExitTimer);
        log.error({ signal, error: error.message }, '[server] Shutdown failed');
        exit(1);
      }
    })();

    return shutdownPromise;
  };
}

async function startServer() {
  // Run database migrations before accepting connections
  try {
    await runMigrations();
    logger.info('[startup] Database migrations complete');
  } catch (migrationErr) {
    logger.error({ error: migrationErr.message }, '[startup] Database migrations failed — continuing');
  }

  // Verify database pool connectivity
  try {
    const dbHealth = await dbHealthCheck();
    if (dbHealth.healthy) {
      logger.info({ pool: getPoolMetrics() }, '[startup] Database pool ready');
    } else {
      logger.warn({ error: dbHealth.error }, '[startup] Database pool connectivity issue');
    }
  } catch (error) {
    logger.error({ error: error.message }, '[startup] Database health check failed');
  }

  validateRedisConfig();
  startConfigPoller();

  const port = process.env.PORT || 3000;
  const app = createApp();
  const server = app.listen(port, () => {
    logger.info({ port }, 'server listening');
  });

  const shutdown = createGracefulShutdown(server);
  const onSigterm = () => shutdown('SIGTERM');
  const onSigint = () => shutdown('SIGINT');

  process.on('SIGTERM', onSigterm);
  process.on('SIGINT', onSigint);
  server.once('close', () => {
    process.off('SIGTERM', onSigterm);
    process.off('SIGINT', onSigint);
  });

  return server;
}

module.exports = {
  createApp,
  createGracefulShutdown,
  startServer
};

if (require.main === module) {
  startServer().catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
