const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { Keypair, Networks, TransactionBuilder, Transaction, Operation, Account, BASE_FEE } = require('@stellar/stellar-sdk');

const app = express();

const ORACLE_HMAC_SECRET = process.env.ORACLE_HMAC_SECRET || '';
const ORACLE_TIMESTAMP_TOLERANCE_SECONDS = 300;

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

app.use(express.json());

// ---------------------------------------------------------------------------
// Health probes: /health/live (liveness) and /health/ready (readiness)
// ---------------------------------------------------------------------------
const HEALTH_CHECK_TIMEOUT_MS = 2000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function checkPostgres(req) {
  const pool = req.app.get('db') || req.app.get('pool') || null;
  if (!pool || typeof pool.query !== 'function') {
    return { status: 'down', error: 'postgres pool unavailable' };
  }
  try {
    await withTimeout(pool.query('SELECT 1'), HEALTH_CHECK_TIMEOUT_MS);
    return { status: 'up' };
  } catch (err) {
    return { status: 'down', error: err && err.message ? err.message : 'unreachable' };
  }
}

async function checkRedis(req) {
  const redis = req.app.get('redis') || null;
  if (!redis || typeof redis.ping !== 'function') {
    return { status: 'down', error: 'redis client unavailable' };
  }
  try {
    await withTimeout(redis.ping(), HEALTH_CHECK_TIMEOUT_MS);
    return { status: 'up' };
  } catch (err) {
    return { status: 'down', error: err && err.message ? err.message : 'unreachable' };
  }
}

app.get('/health/live', (req, res) => {
  return res.status(200).json({
    status: 'ok',
    uptimeSec: Math.floor(process.uptime()),
  });
});

async function handleReadiness(req, res) {
  const [postgres, redis] = await Promise.all([checkPostgres(req), checkRedis(req)]);
  const healthy = postgres.status === 'up' && redis.status === 'up';
  return res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    checks: { postgres, redis },
    uptimeSec: Math.floor(process.uptime()),
  });
}

app.get('/health/ready', handleReadiness);
app.get('/health', handleReadiness);

// ---------------------------------------------------------------------------
// SEP-10 authentication routes
// POST /api/auth/challenge, POST /api/auth/verify, POST /api/auth/refresh
// ---------------------------------------------------------------------------
const CHALLENGE_TTL_SECONDS = 300;
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7;
const STELLAR_NETWORK_PASSPHRASE =
  process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
const AUTH_SERVER_KEYPAIR = process.env.SEP10_SERVER_SECRET
  ? Keypair.fromSecret(process.env.SEP10_SERVER_SECRET)
  : Keypair.random();
const AUTH_HOME_DOMAIN = process.env.SEP10_HOME_DOMAIN || 'localhost';
const AUTH_WEB_AUTH_DOMAIN = process.env.SEP10_WEB_AUTH_DOMAIN || AUTH_HOME_DOMAIN;

function challengeKey(nonce) {
  return `sep10:challenge:${nonce}`;
}

function refreshKey(token) {
  return `sep10:refresh:${token}`;
}

function revokedRefreshKey(token) {
  return `sep10:refresh:revoked:${token}`;
}

function getRedis(req) {
  return req.app.get('redis') || null;
}

function buildChallenge(account) {
  const nonce = crypto.randomBytes(24).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  const manageData = Operation.manageData({
    name: 'SEP-10 challenge',
    value: nonce,
  });
  const tx = new TransactionBuilder(new Account(AUTH_SERVER_KEYPAIR.publicKey(), '0'), {
    fee: BASE_FEE,
    networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
    timebounds: { minTime: 0, maxTime: now + CHALLENGE_TTL_SECONDS },
  })
    .addOperation(manageData)
    .addMemo(require('@stellar/stellar-sdk').Memo.text(nonce))
    .build();
  tx.sign(AUTH_SERVER_KEYPAIR);
  return {
    nonce,
    account,
    networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
    transaction: tx.toXDR(),
    expiresAt: now + CHALLENGE_TTL_SECONDS,
  };
}

function verifyChallengeSignature(challengeXdr, account, signature) {
  if (typeof challengeXdr !== 'string' || typeof account !== 'string' || typeof signature !== 'string') {
    return false;
  }
  try {
    const tx = new Transaction(challengeXdr, STELLAR_NETWORK_PASSPHRASE);
    const keypair = Keypair.fromPublicKey(account);
    const sigBuffer = Buffer.from(signature, 'base64');
    if (sigBuffer.length !== 64) {
      return false;
    }
    const txHash = tx.hash();
    return keypair.verify(txHash, sigBuffer);
  } catch (err) {
    return false;
  }
}

function issueTokens(account) {
  const accessToken = crypto.randomBytes(32).toString('hex');
  const refreshToken = crypto.randomBytes(32).toString('hex');
  return { accessToken, refreshToken, account };
}

app.post('/api/auth/challenge', async (req, res, next) => {
  try {
    const { account } = req.body || {};
    if (typeof account !== 'string' || !account) {
      return res.status(400).json({ error: 'account is required' });
    }
    try {
      Keypair.fromPublicKey(account);
    } catch (err) {
      return res.status(400).json({ error: 'invalid Stellar account' });
    }

    const challenge = buildChallenge(account);
    const redis = getRedis(req);
    if (redis) {
      await redis.set(challengeKey(challenge.nonce), JSON.stringify({ account, transaction: challenge.transaction }), 'EX', CHALLENGE_TTL_SECONDS);
    }

    return res.json({
      transaction: challenge.transaction,
      network_passphrase: challenge.networkPassphrase,
      home_domain: AUTH_HOME_DOMAIN,
      web_auth_