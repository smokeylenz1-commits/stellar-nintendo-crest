const SERVICE_NAME = process.env.SERVICE_NAME || 'ipredict-backend';

const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERN = /(authorization|cookie|secret|password|passwd|token|api[-_]?key|apikey|signature|x-oracle-signature|private[-_]?key|credential)/i;

function redactValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 5) return '[TRUNCATED]';
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = REDACTED;
      } else {
        out[key] = redactValue(val, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function serialize(level, msg, context = {}) {
  const { requestId, ...rest } = context;
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: SERVICE_NAME,
    requestId: requestId || null,
    msg,
  };
  const redacted = redactValue(rest);
  for (const [key, val] of Object.entries(redacted)) {
    if (entry[key] === undefined) {
      entry[key] = val;
    }
  }
  return JSON.stringify(entry);
}

function write(level, msg, context) {
  const line = serialize(level, msg, context);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

const logger = {
  debug: (msg, context) => write('debug', msg, context),
  info: (msg, context) => write('info', msg, context),
  warn: (msg, context) => write('warn', msg, context),
  error: (msg, context) => write('error', msg, context),
};

module.exports = { logger };
