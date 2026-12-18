import { Pool, PoolClient } from 'pg';
import { logger } from '../utils/logger';
import { Registry, Gauge, Histogram, Counter } from 'prom-client';

/**
 * PostgreSQL connection pool for the indexer runner.
 *
 * Tuned for high event burst loads (hundreds of concurrent bet events):
 * - min 5 warm connections to absorb sudden bursts without handshake latency
 * - max 30 connections to bound server-side resource usage
 * - 5000ms statement timeout so runaway queries fail fast instead of
 *   holding a connection and starving the pool
 * - 10000ms idle timeout to reclaim connections after bursts subside
 */
export const pool = new Pool({
  min: 5,
  max: 30,
  idleTimeoutMillis: 10000,
  statement_timeout: 5000,
  query_timeout: 5000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  logger.error('Unexpected error on idle PostgreSQL client', { error: err.message });
});

const MAX_POOL_RETRIES = 3;
const POOL_RETRY_BASE_DELAY_MS = 100;

function isPoolSaturationError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes('timeout exceeded when trying to connect') ||
    message.includes('too many clients already') ||
    message.includes('remaining connection slots are reserved') ||
    message.includes('Connection terminated')
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquire a client from the pool, retrying with exponential backoff when the
 * pool is transiently saturated. Throws the last error if all retries fail.
 */
async function acquireClient(): Promise<PoolClient> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_POOL_RETRIES; attempt++) {
    try {
      return await pool.connect();
    } catch (err) {
      lastError = err;
      if (!isPoolSaturationError(err) || attempt === MAX_POOL_RETRIES) {
        break;
      }
      const backoff = POOL_RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
      logger.warn('PostgreSQL pool saturated, retrying connection', {
        attempt: attempt + 1,
        backoffMs: backoff,
      });
      await delay(backoff);
    }
  }
  throw lastError;
}
export interface BatchStoreTx {
  /** Multi-row `INSERT ... ON CONFLICT DO UPDATE` for one table. */
  upsertMany(table: string, rows: Record<string, unknown>[]): Promise<void>;
  /** Atomically records the last fully applied ledger sequence in the checkpoints table. */
  saveCheckpoint(sequence: number): Promise<void>;
}

export interface LedgerBatchEntry {
  eventId: string;
  tokenAddress: string;
  amount: string;
  ledger: number;
  timestamp: Date;
}

/**
 * Tables that are declaratively partitioned by a timestamp column (#252). Writes to these tables
 * must target the parent table so PostgreSQL routes each row to its quarterly partition; the
 * application never names a partition directly.
 */
export const PARTITIONED_TABLES: Readonly<Record<string, string>> = {
  bets: 'placed_at',
};

/**
 * Tables whose rows are locked during a batch write. Concurrent transactions that touch the same
 * rows must acquire those locks in the same order, otherwise PostgreSQL aborts one of them with a
 * deadlock (#254). Rows of these tables are therefore sorted by their lock key before writing.
 */
export const LOCK_ORDER_COLUMNS: Readonly<Record<string, string>> = {
  leaderboard: 'user_address',
};

/**
 * Returns the quarterly partition name for a timestamp, e.g. `bets_2026_q1`. Mirrors the
 * `bets_<year>_q<quarter>` naming used by the partition management routine so the indexer and the
 * provisioning routine agree on boundaries.
 */
export function quarterlyPartitionName(table: string, at: Date): string {
  const year = at.getUTCFullYear();
  const quarter = Math.floor(at.getUTCMonth() / 3) + 1;
  return `${table}_${year}_q${quarter}`;
}

/**
 * Sorts rows of a lock-ordered table by their lock key (ascending) so every transaction locks the
 * shared rows in the same deterministic order. This is what prevents the deadlocks described in
 * #254 when concurrent bet settlements update overlapping leaderboard rows.
 */
function orderForLocking(table: string, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const column = LOCK_ORDER_COLUMNS[table];
  if (!column) return rows;
  return [...rows].sort((a, b) => {
    const left = String(a[column] ?? '');
    const right = String(b[column] ?? '');
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/** Fetches and applies a single missed ledger so the sequence gap can be closed (#215). */
export type LedgerFetcher = (sequence: number) => Promise<void>;

/** Number of retry attempts allowed to resolve a sequence gap before alerting (#215). */
export const MAX_GAP_RETRIES = 3;

/** Dedicated registry so the indexer's metrics can be scraped from `/metrics` (#214). */
export const indexerMetrics = new Registry();

const latestLedger = new Gauge({
  name: 'stellar_indexer_latest_ledger',
  help: 'Sequence number of the latest ledger fully applied by the indexer.',
  registers: [indexerMetrics],
});

const chainTipLedger = new Gauge({
  name: 'stellar_indexer_chain_tip_ledger',
  help: 'Sequence number of the latest ledger known on the Stellar chain tip.',
  registers: [indexerMetrics],
});

const lagLedgers = new Gauge({
  name: 'stellar_indexer_lag_ledgers',
  help: 'Number of ledgers the indexer is behind the chain tip.',
  registers: [indexerMetrics],
});

const ledgerApplyDuration = new Histogram({
  name: 'stellar_indexer_ledger_apply_seconds',
  help: 'Time spent applying one ledger batch, in seconds.',
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [indexerMetrics],
});

const eventIngestDuration = new Histogram({
  name: 'stellar_indexer_event_ingest_seconds',
  help: 'Time spent ingesting a contract event, in seconds, per event type.',
  labelNames: ['event_type'] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [indexerMetrics],
});

const eventsIngested = new Counter({
  name: 'stellar_indexer_events_ingested_total',
  help: 'Total number of contract events ingested, per event type.',
  labelNames: ['event_type'] as const,
  registers: [indexerMetrics],
});

const sequenceGaps = new Counter({
  name: 'stellar_indexer_sequence_gaps_total',
  help: 'Total number of ledger sequence gaps detected during ingestion.',
  registers: [indexerMetrics],
});

/**
 * Bounded-concurrency / backpressure metrics (#439).
 *
 * `indexer_batch_size` records how many events each flushed batch carried so operators can see
 * whether bursts are being split at {@link MAX_BATCH_EVENTS}. `indexer_batch_flush_duration_ms`
 * tracks how long each flush takes, and `indexer_backpressure_pauses_total` counts how often RPC
 * polling was paused because pending batches hit {@link MAX_PENDING_BATCHES}.
 */
const batchSize = new Histogram({
  name: 'indexer_batch_size',
  help: 'Number of events carried by each flushed ledger batch.',
  buckets: [1, 10, 50, 100, 250, 500, 1000],
  registers: [indexerMetrics],
});

const batchFlushDuration = new Histogram({
  name: 'indexer_batch_flush_duration_ms',
  help: 'Time spent flushing one ledger batch to the database, in milliseconds.',
  buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  registers: [indexerMetrics],
});

const backpressurePauses = new Counter({
  name: 'indexer_backpressure_pauses_total',
  help: 'Total number of times RPC polling was paused due to pending batch backpressure.',
  registers: [indexerMetrics],
});

/** Maximum number of events accumulated in a single batch before it is flushed (#439). */
export const MAX_BATCH_EVENTS = 500;

/** Maximum number of pending (unflushed) batches before RPC polling is paused (#439). */
export const MAX_PENDING_BATCHES = 4;

/** Maximum age of a partial batch before it is flushed so low-traffic ledgers stay real-time (#439). */
export const MAX_BATCH_WAIT_MS = 1000;

/** Records the chain tip so lag can be computed against the latest applied ledger. */
export function observeChainTip(sequence: number): void {
  chainTipLedger.set(sequence);
  const latest = latestLedger.hashMap['']?.value ?? 0;
  lagLedgers.set(Math.max(0, sequence - latest));
}

/** Records the latest fully applied ledger and refreshes the lag gauge. */
export function observeLatestLedger(sequence: number): void {
  latestLedger.set(sequence);
  const tip = chainTipLedger.hashMap['']?.value ?? 0;
  lagLedgers.set(Math.max(0, tip - sequence));
}

/** Times the ingestion of a single contract event, labelled by its event type. */
export async function timeEventIngest<T>(eventType: string, work: () => Promise<T>): Promise<T> {
  const end = eventIngestDuration.startTimer({ event_type: eventType });
  try {
    const result = await work();
    eventsIngested.inc({ event_type: eventType });
    return result;
  } finally {
    end();
  }
}

/**
 * Bounded, backpressure-aware batch accumulator (#439).
 *
 * Events are buffered up to {@link MAX_BATCH_EVENTS}; once full (or once the oldest buffered
 * event has waited {@link MAX_BATCH_WAIT_MS}) the batch is handed to the flush callback. At most
 * {@link MAX_PENDING_BATCHES} batches may be in flight at once; when that limit is reached the
 * accumulator signals backpressure so the caller can pause RPC polling until a flush completes.
 */
export class LedgerBatchAccumulator {
  private buffer: LedgerBatchEntry[] = [];
  private pending = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private paused = false;

  constructor(
    private readonly flush: (entries: LedgerBatchEntry[]) => Promise<void>,
    private readonly maxBatchEvents: number = MAX_BATCH_EVENTS,
    private readonly maxPendingBatches: number = MAX_PENDING_BATCHES,
    private readonly maxBatchWaitMs: number = MAX_BATCH_WAIT_MS,
  ) {}

  /** True when pending batches have reached the high-water mark and polling should pause. */
  get isBackpressured(): boolean {
    return this.paused;
  }

  /** Number of batches currently awaiting flush. */
  get pendingBatches(): number {
    return this.pending;
  }

  /** Number of events currently buffered in the open batch. */
  get bufferedEvents(): number {
    return this.buffer.length;
  }

  /**
   * Adds an event to the open batch. Returns `false` when the caller should pause RPC polling
   * because pending batches have reached {@link maxPendingBatches}.
   */
  add(entry: LedgerBatchEntry): boolean {
    this.buffer.push(entry);
    if (this.buffer.length >= this.maxBatchEvents) {
      void this.flushBuffer();
    } else if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flushBuffer();
      }, this.maxBatchWaitMs);
      if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref();
    }
    return !this.paused;
  }

  /** Flushes any buffered events immediately (e.g. on shutdown). */
  async drain(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushBuffer();
  }

  private async flushBuffer(): Promise<void> {
    if (this.buffer.length === 0) return;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const entries = this.buffer;
    this.buffer = [];
    this.pending += 1;
    if (this.pending >= this.maxPendingBatches && !this.paused) {
      this.paused = true;
      backpressurePauses.inc();
      logger.warn('Indexer backpressure engaged: pausing RPC polling', {
        pendingBatches: this.pending,
        maxPendingBatches: this.maxPendingBatches,
      });
    }
    batchSize.observe(entries.length);
    const end = batchFlushDuration.startTimer();
    try {
      await this.flush(entries);
    } finally {
      end();
      this.pending -= 1;
      if (this.paused && this.pending < this.maxPendingBatches) {
        this.paused = false;
        logger.info('Indexer backpressure released: resuming RPC polling', {
          pendingBatches: this.pending,
        });
      }
    }
  }
}

/**
 * Ensures `sequence` directly follows `previous`. When a gap is detected, every missed sequence
 * is fetched and applied in order before returning, so state never advances past a hole. If the
 * gap cannot be closed within {@link MAX_GAP_RETRIES} attempts, a critical alert is logged and
 * the error is rethrown so the caller does not advance the checkpoint (#215).
 */
export async function ensureSequenceContinuity(
  previous: number | undefined,
  sequence: number,
  fetchLedger: LedgerFetcher,
): Promise<void> {
  if (previous === undefined || sequence === previous + 1) return;

  if (sequence <= previous) {
    // Re-proc
