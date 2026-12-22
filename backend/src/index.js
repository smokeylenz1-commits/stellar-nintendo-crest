const { Pool } = require('pg');
const { createClient } = require('redis');
const swaggerUi = require('swagger-ui-express');
const { logger } = require('./lib/logger');
const { run: runMigrations } = require('./db/migrate');
const createApp = require('./app');

const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = process.env.DATABASE_URL || '';
const REDIS_URL = process.env.REDIS_URL || '';

const PUBLIC_RATE_LIMIT = Number(process.env.RATE_LIMIT_PUBLIC || 60);
const AUTH_RATE_LIMIT = Number(process.env.RATE_LIMIT_AUTH || 300);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 60 * 1000);

const whitelistedIps = (process.env.RATE_LIMIT_WHITELIST_IPS || '')
  .split(',')
  .map((ip) => ip.trim())
  .filter(Boolean);

const trustedIndexerHooks = (process.env.RATE_LIMIT_TRUSTED_HOOKS || '')
  .split(',')
  .map((hook) => hook.trim())
  .filter(Boolean);

let pool = null;
let redisClient = null;

/**
 * Initialize PostgreSQL connection pool.
 * Returns null if DATABASE_URL is not configured.
 */
async function initializePool() {
  if (!DATABASE_URL) {
    logger.warn('DATABASE_URL not configured; database features will be unavailable');
    return null;
  }

  pool = new Pool({ connectionString: DATABASE_URL });
  
  // Test the connection
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
    logger.info('PostgreSQL connection established');
  } finally {
    client.release();
  }

  return pool;
}

/**
 * Initialize Redis client for rate limiting and caching.
 * Returns null if REDIS_URL is not configured.
 */
async function initializeRedis() {
  if (!REDIS_URL) {
    logger.warn('REDIS_URL not configured; using in-memory rate limiting');
    return null;
  }

  redisClient = createClient({ url: REDIS_URL });
  
  redisClient.on('error', (err) => {
    logger.error('Redis connection error', { error: err.message });
  });

  try {
    await redisClient.connect();
    logger.info('Redis connection established');
  } catch (err) {
    logger.error('Redis connection failed; falling back to in-memory rate limiting', {
      error: err.message,
    });
    redisClient = null;
  }

  return redisClient;
}

/**
 * Run database migrations with the pool.
 */
async function runDatabaseMigrations() {
  if (!pool) {
    logger.info('Skipping migrations: database not configured');
    return;
  }

  try {
    await runMigrations({ pool, direction: 'up' });
  } catch (err) {
    logger.error('Migration failed', { error: err.message });
    throw err;
  }
}

// In-memory fallback token bucket store used when Redis is unavailable.
const memoryBuckets = new Map();

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function getWalletAddress(req) {
  const header = req.headers['x-wallet-address'];
  if (typeof header === 'string' && header.trim().length > 0) {
    return header.trim().toLowerCase();
  }
  return null;
}

function isWhitelisted(req) {
  const ip = getClientIp(req);
  if (whitelistedIps.includes(ip)) {
    return true;
  }
  const hook = req.headers['x-indexer-hook'];
  if (typeof hook === 'string' && trustedIndexerHooks.includes(hook.trim())) {
    return true;
  }
  return false;
}

async function consumeToken(key, limit, windowMs) {
  const now = Date.now();
  const refillRate = limit / windowMs;

  if (redisClient && redisClient.isOpen) {
    const script = `
      local key = KEYS[1]
      local limit = tonumber(ARGV[1])
      local now = tonumber(ARGV[2])
      local refill = tonumber(ARGV[3])
      local window = tonumber(ARGV[4])
      local data = redis.call('HMGET', key, 'tokens', 'ts')
      local tokens = tonumber(data[1])
      local ts = tonumber(data[2])
      if tokens == nil then tokens = limit end
      if ts == nil then ts = now end
      local elapsed = math.max(0, now - ts)
      tokens = math.min(limit, tokens + elapsed * refill)
      local allowed = 0
      if tokens >= 1 then
        tokens = tokens - 1
        allowed = 1
      end
      redis.call('HMSET', key, 'tokens', tokens, 'ts', now)
      redis.call('PEXPIRE', key, window)
      return { allowed, math.floor(tokens) }
    `;
    try {
      const result = await redisClient.eval(script, {
        keys: [key],
        arguments: [String(limit), String(now), String(refillRate), String(windowMs)],
      });
      return { allowed: Number(result[0]) === 1, remaining: Number(result[1]) };
    } catch (err) {
      logger.error('Redis rate limit eval failed, falling back to memory', {
        error: err.message,
      });
    }
  }

  let bucket = memoryBuckets.get(key);
  if (!bucket) {
    bucket = { tokens: limit, ts: now };
  }
  const elapsed = Math.max(0, now - bucket.ts);
  bucket.tokens = Math.min(limit, bucket.tokens + elapsed * refillRate);
  let allowed = false;
  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    allowed = true;
  }
  bucket.ts = now;
  memoryBuckets.set(key, bucket);
  return { allowed, remaining: Math.floor(bucket.tokens) };
}

async function rateLimitMiddleware(req, res, next) {
  if (isWhitelisted(req)) {
    return next();
  }

  const wallet = getWalletAddress(req);
  const authenticated = Boolean(wallet);
  const limit = authenticated ? AUTH_RATE_LIMIT : PUBLIC_RATE_LIMIT;
  const key = authenticated ? `ratelimit:wallet:${wallet}` : `ratelimit:ip:${getClientIp(req)}`;

  try {
    const { allowed, remaining } = await consumeToken(key, limit, RATE_LIMIT_WINDOW_MS);
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, remaining)));
    if (!allowed) {
      const retryAfter = Math.ceil(RATE_LIMIT_WINDOW_MS / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: 'Too Many Requests',
        message: 'Rate limit exceeded. Please retry later.',
        retryAfter,
      });
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

const MARKET_CATEGORIES = ['crypto', 'sports', 'tech', 'politics'];
const MARKET_STATUSES = ['active', 'resolved', 'closed'];

// OpenAPI/Swagger documentation spec
const openApiSpec = {
  openapi: '3.0.0',
  info: {
    title: 'Stellar Predict API',
    version: '1.0.0',
    description: 'Prediction markets on Stellar blockchain',
  },
  servers: [
    { url: 'http://localhost:3000', description: 'Development' },
    { url: 'https://api.example.com', description: 'Production' },
  ],
  components: {
    schemas: {
      HealthResponse: {
        type: 'object',
        properties: {
          status: { type: 'string', example: 'ok' },
        },
        required: ['status'],
      },
      RateLimitError: {
        type: 'object',
        properties: {
          error: { type: 'string', example: 'Too Many Requests' },
          message: { type: 'string', example: 'Rate limit exceeded. Please retry later.' },
          retryAfter: { type: 'integer', example: 60 },
        },
        required: ['error', 'message', 'retryAfter'],
      },
      Market: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          question: { type: 'string' },
          description: { type: 'string' },
          category: { type: 'string', enum: MARKET_CATEGORIES },
          status: { type: 'string', enum: MARKET_STATUSES },
          createdAt: { type: 'string', nullable: true },
        },
        required: ['id', 'question', 'category', 'status'],
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Service health check',
        tags: ['System'],
        responses: {
          200: {
            description: 'Service is healthy',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/HealthResponse' },
              },
            },
          },
          429: {
            description: 'Rate limit exceeded',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RateLimitError' },
              },
            },
          },
        },
      },
    },
    '/api/markets': {
      get: {
        summary: 'Search and filter markets',
        tags: ['Markets'],
        parameters: [
          { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Full-text search term' },
          { name: 'category', in: 'query', schema: { type: 'string', enum: MARKET_CATEGORIES } },
          { name: 'status', in: 'query', schema: { type: 'string', enum: MARKET_STATUSES } },
        ],
        responses: {
          200: {
            description: 'Matching markets ordered by relevance',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    data: { type: 'array', items: { $ref: '#/components/schemas/Market' } },
                    meta: { type: 'object' },
                  },
                },
              },
            },
          },
          400: { description: 'Invalid category or status' },
          429: {
            description: 'Rate limit exceeded',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RateLimitError' },
              },
            },
          },
        },
      },
    },
  },
};

/**
 * Bootstrap and start the application server.
 */
async function start() {
  try {
    logger.info('Starting server', { port: PORT });

    // Initialize PostgreSQL pool (optional, fails gracefully if not configured)
    pool = await initializePool();

    // Initialize Redis (optional, falls back to in-memory)
    redisClient = await initializeRedis();

    // Run database migrations if pool is available
    await runDatabaseMigrations();

    // Create Express app with factory function
    const app = createApp();

    // Store references for middleware and routes to access
    if (pool) {
      app.set('db', pool);
    }
    if (redisClient) {
      app.set('redis', redisClient);
    }

    // Apply rate limiting middleware
    app.use(rateLimitMiddleware);

    // OpenAPI/Swagger endpoints
    app.get('/api/docs/json', (req, res) => {
      res.json(openApiSpec);
    });

    app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

    // Health check endpoint
    app.get('/health', (req, res) => {
      res.json({ status: 'ok' });
    });

    // Create HTTP server
    const server = app.listen(PORT, '0.0.0.0', () => {
      logger.info('Server started', { port: PORT });
    });

    // Graceful shutdown handlers
    const shutdown = async (signal) => {
      logger.info(`Received ${signal}; shutting down gracefully`);

      // Close HTTP server (stop accepting new connections)
      server.close(async () => {
        logger.info('HTTP server closed');

        try {
          // Drain Redis connections
          if (redisClient && redisClient.isOpen) {
            await redisClient.quit();
            logger.info('Redis connection closed');
          }

          // Drain PostgreSQL connections
          if (pool) {
            await pool.end();
            logger.info('PostgreSQL pool closed');
          }

          process.exit(0);
        } catch (err) {
          logger.error('Error during shutdown', { error: err.message });
          process.exit(1);
        }
      });

      // Force shutdown after 30 seconds
      setTimeout(() => {
        logger.error('Forced shutdown after 30 second timeout');
        process.exit(1);
      }, 30 * 1000);
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

  } catch (err) {
    logger.error('Failed to start server', { error: err.message });
    process.exit(1);
  }
}

// Start the server if this is the main module
if (require.main === module) {
  start();
}

module.exports = { start, createApp };
