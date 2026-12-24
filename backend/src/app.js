const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { Keypair, Networks, TransactionBuilder, Transaction, Operation, Account, BASE_FEE } = require('@stellar/stellar-sdk');
const { logger } = require('./lib/logger');

const ORACLE_HMAC_SECRET = process.env.ORACLE_HMAC_SECRET || '';
const ORACLE_TIMESTAMP_TOLERANCE_SECONDS = 300;

// Validated X-Request-Id: 1-128 chars of URL-safe characters.
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || 'https://app.example.com,https://www.example.com')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

// Whitelist for referral display names: alphanumerics, underscore and hyphen only.
const DISPLAY_NAME_PATTERN = /^[a-zA-Z0-9_-]{3,20}$/;

// Common Unicode confusables mapped to their ASCII lookalikes so that
// homoglyph impersonation attempts are normalized before validation.
const HOMOGLYPH_MAP = {
  // Cyrillic
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041A': 'K', '\u041C': 'M',
  '\u041D': 'H', '\u041E': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T',
  '\u0425': 'X', '\u0423': 'Y', '\u0405': 'S', '\u0406': 'I', '\u0408': 'J',
  '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c',
  '\u0443': 'y', '\u0445': 'x', '\u0455': 's', '\u0456': 'i', '\u0458': 'j',
  // Greek
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H',
  '\u0399': 'I', '\u039A': 'K', '\u039C': 'M', '\u039D': 'N', '\u039F': 'O',
  '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y', '\u03A7': 'X', '\u03BF': 'o',
  '\u03B1': 'a', '\u03B5': 'e', '\u03B9': 'i', '\u03BA': 'k', '\u03BD': 'v',
  '\u03C1': 'p', '\u03C5': 'u', '\u03C7': 'x',
  // Fullwidth Latin
  '\uFF21': 'A', '\uFF22': 'B', '\uFF23': 'C', '\uFF24': 'D', '\uFF25': 'E',
  '\uFF26': 'F', '\uFF27': 'G', '\uFF28': 'H', '\uFF29': 'I', '\uFF2A': 'J',
  '\uFF2B': 'K', '\uFF2C': 'L', '\uFF2D': 'M', '\uFF2E': 'N', '\uFF2F': 'O',
  '\uFF30': 'P', '\uFF31': 'Q', '\uFF32': 'R', '\uFF33': 'S', '\uFF34': 'T',
  '\uFF35': 'U', '\uFF36': 'V', '\uFF37': 'W', '\uFF38': 'X', '\uFF39': 'Y',
  '\uFF3A': 'Z',
  '\uFF41': 'a', '\uFF42': 'b', '\uFF43': 'c', '\uFF44': 'd', '\uFF45': 'e',
  '\uFF46': 'f', '\uFF47': 'g', '\uFF48': 'h', '\uFF49': 'i', '\uFF4A': 'j',
  '\uFF4B': 'k', '\uFF4C': 'l', '\uFF4D': 'm', '\uFF4E': 'n', '\uFF4F': 'o',
  '\uFF50': 'p', '\uFF51': 'q', '\uFF52': 'r', '\uFF53': 's', '\uFF54': 't',
  '\uFF55': 'u', '\uFF56': 'v', '\uFF57': 'w', '\uFF58': 'x', '\uFF59': 'y',
  '\uFF5A': 'z',
};

/**
 * Normalize Unicode confusable characters to their ASCII equivalents.
 * @param {string} value
 * @returns {string}
 */
function normalizeHomoglyphs(value) {
  return value.replace(/[\u0080-\uFFFF]/g, (char) => HOMOGLYPH_MAP[char] || char);
}

/**
 * Sanitize a referral display name against XSS and homoglyph impersonation.
 * Strips HTML/script content, normalizes confusables, then enforces the
 * `^[a-zA-Z0-9_-]{3,20}$` whitelist and length constraint.
 * @param {string} name
 * @returns {string|null} sanitized name, or null when invalid
 */
function sanitizeDisplayName(name) {
  if (typeof name !== 'string') {
    return null;
  }

  // Remove any HTML tags and script content before further processing.
  const stripped = name
    .replace(/<[^>]*>/g, '')
    .replace(/[<>"'`]/g, '')
    .trim();

  const normalized = normalizeHomoglyphs(stripped);

  if (!DISPLAY_NAME_PATTERN.test(normalized)) {
    return null;
  }

  return normalized;
}

/**
 * Create and configure an Express application with middleware and routes.
 * This is a factory function that returns a configured app instance.
 * The app will have access to db and redis via app.get('db') and app.get('redis').
 * @returns {express.Application}
 */
function createApp() {
  const app = express();

  // Request correlation + structured access logging middleware.
  app.use((req, res, next) => {
    const incoming = req.headers['x-request-id'];
    const requestId =
      typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming)
        ? incoming
        : crypto.randomUUID();

    req.id = requestId;
    res.setHeader('X-Request-Id', requestId);

    const start = process.hrtime.bigint();

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
      const routePattern = req.route && req.route.path ? `${req.baseUrl || ''}${req.route.path}` : req.path;
      logger.info('request completed', {
        requestId,
        method: req.method,
        route: routePattern,
        status: res.statusCode,
        durationMs: Math.round(durationMs * 1000) / 1000,
      });
    });

    next();
  });

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", 'https://trusted-cdn.example.com'],
          connectSrc: ["'self'", 'https://api.example.com'],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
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
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Oracle-Signature', 'X-Oracle-Timestamp'],
      credentials: true,
      maxAge: 86400,
    })
  );

  // Capture the raw request body for HMAC-verified oracle webhooks before JSON parsing.
  app.use('/api/oracle/webhook', express.raw({ type: '*/*', limit: '100kb' }));

  app.use(express.json({ limit: '100kb' }));

  // ---------------------------------------------------------------------------
  // Prometheus metrics (issue #405)
  // ---------------------------------------------------------------------------
  // Aggregates pg-pool gauges (backend/src/db/pool-telemetry.ts), HTTP request
  // counters/latency histograms, and indexer metrics into Prometheus text
  // exposition format served at GET /metrics.

  const METRICS_AUTH_TOKEN = process.env.METRICS_AUTH_TOKEN || '';
  const METRICS_ALLOWED_CIDRS = (process.env.METRICS_ALLOWED_CIDRS || '127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16')
    .split(',')
    .map((cidr) => cidr.trim())
    .filter(Boolean);

  function ipToLong(ip) {
    const parts = ip.split('.').map((p) => parseInt(p, 10));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
      return null;
    }
    return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
  }

  function isIpInCidr(ip, cidr) {
    if (!cidr.includes('/')) {
      return ip === cidr;
    }
    const [range, bitsRaw] = cidr.split('/');
    const bits = parseInt(bitsRaw, 10);
    const ipLong = ipToLong(ip);
    const rangeLong = ipToLong(range);
    if (ipLong === null || rangeLong === null || !Number.isFinite(bits) || bits < 0 || bits > 32) {
      return false;
    }
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (ipLong & mask) === (rangeLong & mask);
  }

  function normalizeClientIp(req) {
    const raw = (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    return raw;
  }

  function isMetricsRequestAllowed(req) {
    if (METRICS_AUTH_TOKEN) {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-metrics-token'];
      if (typeof token === 'string' && token.length > 0) {
        const a = Buffer.from(token);
        const b = Buffer.from(METRICS_AUTH_TOKEN);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          return true;
        }
      }
    }
    const ip = normalizeClientIp(req);
    if (!ip) return false;
    return METRICS_ALLOWED_CIDRS.some((cidr) => isIpInCidr(ip, cidr));
  }

  const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
  const httpRequestCounts = new Map();
  const httpRequestDurations = new Map();

  function escapeLabelValue(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  }

  function recordHttpRequest(method, route, statusCode, durationSeconds) {
    const key = `${method}|${route}|${statusCode}`;
    httpRequestCounts.set(key, (httpRequestCounts.get(key) || 0) + 1);

    const durKey = `${method}|${route}`;
    let buckets = httpRequestDurations.get(durKey);
    if (!buckets) {
      buckets = { counts: new Array(HTTP_DURATION_BUCKETS.length).fill(0), sum: 0, count: 0 };
      httpRequestDurations.set(durKey, buckets);
    }
    for (let i = 0; i < HTTP_DURATION_BUCKETS.length; i += 1) {
      if (durationSeconds <= HTTP_DURATION_BUCKETS[i]) {
        buckets.counts[i] += 1;
      }
    }
    buckets.sum += durationSeconds;
    buckets.count += 1;
  }

  app.use((req, res, next) => {
    if (req.path === '/metrics') {
      return next();
    }
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
      const route = req.route?.path || req.baseUrl || req.path || 'unknown';
      recordHttpRequest(req.method, route, res.statusCode, durationSeconds);
    });
    return next();
  });

  function renderHttpMetrics() {
    const lines = [];
    lines.push('# HELP http_requests_total Total number of HTTP requests.');
    lines.push('# TYPE http_requests_total counter');
    for (const [key, count] of httpRequestCounts.entries()) {
      const [method, route, status] = key.split('|');
      lines.push(
        `http_requests_total{method="${escapeLabelValue(method)}",route="${escapeLabelValue(route)}",status="${escapeLabelValue(status)}"} ${count}`
      );
    }

    lines.push('# HELP http_request_duration_seconds HTTP request latency in seconds.');
    lines.push('# TYPE http_request_duration_seconds histogram');
    for (const [durKey, buckets] of httpRequestDurations.entries()) {
      const [method, route] = durKey.split('|');
      const labels = `method="${escapeLabelValue(method)}",route="${escapeLabelValue(route)}"`;
      for (let i = 0; i < HTTP_DURATION_BUCKETS.length; i += 1) {
        lines.push(
          `http_request_duration_seconds_bucket{${labels},le="${HTTP_DURATION_BUCKETS[i]}"} ${buckets.counts[i]}`
        );
      }
      lines.push(`http_request_duration_seconds_bucket{${labels},le="+Inf"} ${buckets.count}`);
      lines.push(`http_request_duration_seconds_sum{${labels}} ${buckets.sum}`);
      lines.push(`http_request_duration_seconds_count{${labels}} ${buckets.count}`);
    }
    return lines.join('\n');
  }

  function renderPoolMetrics() {
    const poolMetrics = app.get('poolMetrics');
    if (!poolMetrics) return '';
    const lines = [];
    lines.push('# HELP pg_pool_active_connections Number of active PostgreSQL pool connections.');
    lines.push('# TYPE pg_pool_active_connections gauge');
    lines.push(`pg_pool_active_connections ${poolMetrics.activeConnections || 0}`);
    lines.push('# HELP pg_pool_idle_connections Number of idle PostgreSQL pool connections.');
    lines.push('# TYPE pg_pool_idle_connections gauge');
    lines.push(`pg_pool_idle_connections ${poolMetrics.idleConnections || 0}`);
    lines.push('# HELP pg_pool_waiting_queries Number of queries waiting for a PostgreSQL pool connection.');
    lines.push('# TYPE pg_pool_waiting_queries gauge');
    lines.push(`pg_pool_waiting_queries ${poolMetrics.waitingQueries || 0}`);
    return lines.join('\n');
  }

  function renderIndexerMetrics() {
    const indexerMetrics = app.get('indexerMetrics');
    if (!indexerMetrics) return '';
    if (typeof indexerMetrics.render === 'function') {
      return indexerMetrics.render();
    }
    if (typeof indexerMetrics.serialize === 'function') {
      return indexerMetrics.serialize();
    }
    return '';
  }

  app.get('/metrics', (req, res) => {
    if (!isMetricsRequestAllowed(req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const sections = [renderHttpMetrics(), renderPoolMetrics(), renderIndexerMetrics()].filter(Boolean);
    res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    return res.send(`${sections.join('\n')}\n`);
  });

  // Audit log querying API for security auditors.
  // Reads from the immutable `audit_logs` table (see migration 0011).
  // Supports filtering by actor, action, entity_type, entity_id and time range.
  const AUDIT_LOG_MAX_LIMIT = 200;
  const AUDIT_LOG_DEFAULT_LIMIT = 50;

  function parseAuditLogFilters(query) {
    const filters = {};
    const where = [];
    const params = [];

    const addEq = (column, value) => {
      if (value === undefined || value === null || value === '') return;
      params.push(value);
      where.push(`${column} = $${params.length}`);
    };

    addEq('actor', query.actor);
    addEq('action', query.action);
    addEq('entity_type', query.entity_type);
    addEq('entity_id', query.entity_id);

    if (query.from) {
      params.push(query.from);
      where.push(`created_at >= $${params.length}`);
    }
    if (query.to) {
      params.push(query.to);
      where.push(`created_at <= $${params.length}`);
    }

    let limit = parseInt(query.limit, 10);
    if (!Number.isFinite(limit) || limit <= 0) limit = AUDIT_LOG_DEFAULT_LIMIT;
    if (limit > AUDIT_LOG_MAX_LIMIT) limit = AUDIT_LOG_MAX_LIMIT;

    let offset = parseInt(query.offset, 10);
    if (!Number.isFinite(offset) || offset < 0) offset = 0;

    filters.where = where.length ? `WHERE ${where.join(' AND ')}` : '';
    filters.params = params;
    filters.limit = limit;
    filters.offset = offset;
    return filters;
  }

  app.get('/api/audit-logs', async (req, res, next) => {
    try {
      const db = req.app.get('db');
      if (!db) {
        return res.status(503).json({ error: 'Database unavailable' });
      }

      const { where, params, limit, offset } = parseAuditLogFilters(req.query);
      const listParams = params.concat([limit, offset]);
      const sql = `
        SELECT id, actor, action, entity_type, entity_id, ip_address, metadata, created_at
        FROM audit_logs
        ${where}
        ORDER BY created_at DESC, id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}
      `;

      const { rows } = await db.query(sql, listParams);
      return res.json({ data: rows, limit, offset });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/api/audit-logs/:id', async (req, res, next) => {
    try {
      const db = req.app.get('db');
      if (!db) {
        return res.status(503).json({ error: 'Database unavailable' });
      }

      const { rows } = await db.query(
        `SELECT id, actor, action, entity_type, entity_id, ip_address, metadata, created_at
         FROM audit_logs WHERE id = $1`,
        [req.params.id]
      );

      if (rows.length === 0) {
        return res.status(404).json({ error: 'Audit log entry not found' });
      }
      return res.json({ data: rows[0] });
    } catch (err) {
      return next(err);
    }
  });

  // Centralized error handler returning standardized JSON envelopes.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const requestId = req.id || req.headers['x-request-id'] || crypto.randomUUID();
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'Internal server error';

    if (err && err.type === 'entity.too.large') {
      status = 413;
      code = 'PAYLOAD_TOO_LARGE';
      message = 'Request payload exceeds the 100kb limit';
    } else if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      status = 400;
      code = 'INVALID_JSON';
      message = 'Malformed JSON request body';
    } else if (err && err.message === 'Not allowed by CORS') {
      status = 403;
      code = 'CORS_FORBIDDEN';
      message = 'Origin not allowed by CORS policy';
    } else if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
      status = err.status;
      code = err.code || 'BAD_REQUEST';
      message = err.message || 'Bad request';
    }

    if (status >= 500 && process.env.NODE_ENV !== 'production' && err && err.message) {
      message = err.message;
    }

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({ error: { code, message, requestId } });
  });

  return app;
}

module.exports = createApp;
module.exports.sanitizeDisplayName = sanitizeDisplayName;
