import http from 'http';
import { URL } from 'url';
import { tokenMetrics } from './token-metrics';
import { txLatency } from './tx-latency';
import { metrics } from './metrics';

const PORT = Number(process.env.INDEXER_PORT || 3001);
const MAX_LAG_LEDGERS = 100;

export interface IndexerHealthState {
  lastLedger: number;
  chainHead: number;
  isWriter: boolean;
  halted: boolean;
}

const state: IndexerHealthState = {
  lastLedger: 0,
  chainHead: 0,
  isWriter: false,
  halted: false,
};

export function updateIndexerHealth(partial: Partial<IndexerHealthState>): void {
  Object.assign(state, partial);
}

function getLagLedgers(): number {
  return Math.max(0, state.chainHead - state.lastLedger);
}

function renderHealth(): { statusCode: number; body: Record<string, unknown> } {
  const lagLedgers = getLagLedgers();
  const unhealthy = lagLedgers > MAX_LAG_LEDGERS || state.halted;
  return {
    statusCode: unhealthy ? 503 : 200,
    body: {
      lastLedger: state.lastLedger,
      chainHead: state.chainHead,
      lagLedgers,
      isWriter: state.isWriter,
      status: unhealthy ? 'unhealthy' : 'ok',
    },
  };
}

function renderMetrics(): string {
  const lines: string[] = [];
  lines.push('# HELP indexer_lag_ledgers Number of ledgers the indexer is behind chain head');
  lines.push('# TYPE indexer_lag_ledgers gauge');
  lines.push(`indexer_lag_ledgers ${getLagLedgers()}`);

  lines.push('# HELP rpc_errors_total Total number of RPC errors');
  lines.push('# TYPE rpc_errors_total counter');
  lines.push(`rpc_errors_total ${metrics.rpcErrorsTotal ?? 0}`);

  const circulation = tokenMetrics.getCirculationSnapshot?.() ?? {};
  for (const [token, value] of Object.entries(circulation)) {
    lines.push(`# HELP token_circulation Token circulation for ${token}`);
    lines.push('# TYPE token_circulation gauge');
    lines.push(`token_circulation{token="${token}"} ${value}`);
  }

  const latencyBuckets = txLatency.getHistogramSnapshot?.() ?? {};
  for (const [bucket, count] of Object.entries(latencyBuckets)) {
    lines.push(`tx_confirmation_latency_bucket{le="${bucket}"} ${count}`);
  }
  lines.push('# HELP tx_confirmation_latency_seconds Transaction confirmation latency');
  lines.push('# TYPE tx_confirmation_latency_seconds histogram');

  return lines.join('\n') + '\n';
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);
  if (req.method !== 'GET') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method Not Allowed');
    return;
  }

  if (url.pathname === '/health') {
    const { statusCode, body } = renderHealth();
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }

  if (url.pathname === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(renderMetrics());
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log(`[indexer] health/metrics server listening on :${PORT}`);
});

function shutdown(): void {
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

export { server };
