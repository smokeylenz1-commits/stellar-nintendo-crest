const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { run: runMigrations } = require('./db/migrate');

const app = express();

const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || 'https://app.example.com,https://www.example.com')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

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

let redisClient = null;
if (process.env.REDIS_URL) {
  redisClient = createClient({ url: process.env.REDIS_URL });
  redisClient.on('error', (err) => {
    console.error('Redis rate limit store error:', err.message);
  });
  redisClient.connect().catch((err) => {
    console.error('Redis rate limit store connection failed:', err.message);
  });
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
      console.error('Redis rate limit eval failed, falling back to memory:', err.message);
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

// --- Prometheus metrics registry (issue #405) ---
// Aggregates pg-pool gauges (db/pool-telemetry.ts), HTTP request metrics, and
// indexer metrics (indexer/metrics.ts) into Prometheus text exposition format.
const METRICS_AUTH_TOKEN = process.env.METRICS_AUTH_TOKEN || '';
const METRICS_ALLOWED_CIDRS = (process.env.METRICS_ALLOWED_CIDRS || '127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16')
  .split(',')
  .map((cidr) => cidr.trim())
  .filter(Boolean);

const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

const httpMetrics = {
  requests: new Map(), // key: `${method}|${route}|${status}` -> count
  durations: new Map(), // key: `${method}|${route}` -> { buckets: number[], sum, count }
};

function normalizeRoute(req) {
  if (req.route && req.route.path) {
    return `${req.baseUrl || ''}${req.route.path}`;
  }
  return req.path || 'unknown';
}

function recordHttpRequest(req, res, durationSeconds) {
  const method = req.method;
  const route = normalizeRoute(req);
  const status = String(res.statusCode);
  const reqKey = `${method}|${route}|${status}`;
  httpMetrics.requests.set(reqKey, (httpMetrics.requests.get(reqKey) || 0) + 1);

  const durKey = `${method}|${route}`;
  let entry = httpMetrics.durations.get(durKey);
  if (!entry) {
    entry = { buckets: new Array(HTTP_DURATION_BUCKETS.length).fill(0), sum: 0, count: 0 };
    httpMetrics.durations.set(durKey, entry);
  }
  entry.sum += durationSeconds;
  entry.count += 1;
  for (let i = 0; i < HTTP_DURATION_BUCKETS.length; i += 1) {
    if (durationSeconds <= HTTP_DURATION_BUCKETS[i]) {
      entry.buckets[i] += 1;
    }
  }
}

function escapeLabelValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function renderHttpMetrics() {
  const lines = [];
  lines.push('# HELP http_requests_total Total number of HTTP requests.');
  lines.push('# TYPE http_requests_total counter');
  for (const [key, count] of httpMetrics.requests.entries()) {
    const [method, route, status] = key.split('|');
    lines.push(
      `http_requests_total{method="${escapeLabelValue(method)}",route="${escapeLabelValue(route)}",status="${escapeLabelValue(status)}"} ${count}`
    );
  }

  lines.push('# HELP http_request_duration_seconds HTTP request latency in seconds.');
  lines.push('# TYPE http_request_duration_seconds histogram');
  for (const [key, entry] of httpMetrics.durations.entries()) {
    const [method, route] = key.split('|');
    const labels = `method="${escapeLabelValue(method)}",route="${escapeLabelValue(route)}"`;
    for (let i = 0; i < HTTP_DURATION_BUCKETS.length; i += 1) {
      lines.push(
        `http_request_duration_seconds_bucket{${labels},le="${HTTP_DURATION_BUCKETS[i]}"} ${entry.buckets[i]}`
      );
    }
    lines.push(`http_request_duration_seconds_bucket{${labels},le="+Inf"} ${entry.count}`);
    lines.push(`http_request_duration_seconds_sum{${labels}} ${entry.sum}`);
    lines.push(`http_request_duration_seconds_count{${labels}} ${entry.count}`);
  }
  return lines.join('\n');
}

function renderPoolMetrics() {
  // pg-pool gauges are updated by db/pool-telemetry.ts via instrumentPool().
  const gauges = [
    ['pg_pool_active_connections', 'Number of active PostgreSQL pool connections.', 'pgPoolActiveConnections'],
    ['pg_pool_idle_connections', 'Number of idle PostgreSQL pool connections.', 'pgPoolIdleConnections'],
    ['pg_pool_waiting_queries', 'Number of queries waiting for a PostgreSQL connection.', 'pgPoolWaitingQueries'],
  ];
  const lines = [];
  for (const [name, help, key] of gauges) {
    const value = Number(globalThis[key] ?? 0);
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} gauge`);
    lines.push(`${name} ${Number.isFinite(value) ? value : 0}`);
  }
  return lines.join('\n');
}

function renderIndexerMetrics() {
  // Indexer metrics are registered on the shared registry in indexer/metrics.ts.
  try {
    const indexerMetrics = require('./indexer/metrics');
    if (indexerMetrics && typeof indexerMetrics.render === 'function') {
      return indexerMetrics.render();
    }
    if (indexerMetrics && typeof indexerMetrics.getMetrics === 'function') {
      return indexerMetrics.getMetrics();
    }
  } catch (err) {
    // Indexer metrics module is optional; ignore if unavailable.
  }
  return '';
}

function renderPrometheusMetrics() {
  const sections = [renderHttpMetrics(), renderPoolMetrics(), renderIndexerMetrics()].filter(Boolean);
  return `${sections.join('\n')}\n`;
}

function ipToLong(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function isIpInCidr(ip, cidr) {
  if (!cidr.includes('/')) {
    return ip === cidr;
  }
  const [range, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const ipLong = ipToLong(ip);
  const rangeLong = ipToLong(range);
  if (ipLong === null || rangeLong === null || Number.isNaN(bits)) {
    return false;
  }
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipLong & mask) === (rangeLong & mask);
}

function isMetricsAllowed(req) {
  if (METRICS_AUTH_TOKEN) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : header.trim();
    if (token === METRICS_AUTH_TOKEN) {
      return true;
    }
  }
  const ip = getClientIp(req);
  return METRICS_ALLOWED_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
}

app.get('/metrics', (req, res) => {
  if (!isMetricsAllowed(req)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  return res.status(200).send(renderPrometheusMetrics());
});

app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
    recordHttpRequest(req, res, durationSeconds);
  });
  next();
});

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://trusted-cdn.example.com'],
        connectSrc: ["'self'", ...allowedOrigins],
        imgSrc: ["'self'", 'data:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: [],
      },
    },
    strictTransportSecurity: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
    frameguard: { action: 'deny' },
    noSniff: true,
    referrerPolicy: { policy: 'no-referrer' },
  })
);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Wallet-Address', 'X-Indexer-Hook'],
  })
);

app.use(express.json());

app.use(rateLimitMiddleware);

const MARKET_CATEGORIES = ['crypto', 'sports', 'tech', 'politics'];
const MARKET_STATUSES = ['active', 'resolved', 'closed'];

// In-memory market store used by the search/filter endpoint. When a PostgreSQL
// pool is configured, the same query shape is executed against the markets
// table which carries a GIN index on the tsvector of question + description.
const markets = [];

function normalizeMarket(market) {
  return {
    id: market.id,
    question: market.question,
    description: market.description || '',
    category: market.category,
    status: market.status,
    createdAt: market.createdAt || null,
  };
}

function buildMarketSearchQuery({ q, category, status }) {
  const conditions = [];
  const params = [];

  if (q) {
    params.push(q);
    conditions.push(
      `to_tsvector('english', coalesce(question, '') || ' ' || coalesce(description, '')) @@ plainto_tsquery('english', $${params.length})`
    );
  }
  if (category) {
    params.push(category);
    conditions.push(`category = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderBy = q
    ? `ORDER BY ts_rank(to_tsvector('english', coalesce(question, '') || ' ' || coalesce(description, '')), plainto_tsquery('english', $1)) DESC`
    : 'ORDER BY created_at DESC';

  return {
    text: `SELECT id, question, description, category, status, created_at FROM markets ${where} ${orderBy}`,
    params,
  };
}

function searchMarketsInMemory({ q, category, status }) {
  const term = q ? q.toLowerCase() : null;
  const results = markets.filter((market) => {
    if (category && market.category !== category) return false;
    if (status && market.status !== status) return false;
    if (term) {
      const haystack = `${market.question} ${market.description}`.toLowerCase();
      if (!haystack.includes(term)) return false;
    }
    return true;
  });

  if (term) {
    results.sort((a, b) => {
      co

/* … truncated 7540 chars — edit only what you need near the top … */
