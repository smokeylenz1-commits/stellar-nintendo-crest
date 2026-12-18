import { Router, Request, Response } from 'express';
import { Pool } from 'pg';

/**
 * Prometheus-style metrics endpoint for the indexer.
 *
 * Exposes indexer progress plus oracle treasury / bond health gauges so that
 * alerting rules can fire when the relayer wallet runs low on XLM or the
 * escrowed challenge bond capacity is depleted.
 */

export interface OracleTreasurySnapshot {
  /** Relayer wallet XLM balance (in XLM, not stroops). */
  walletXlm: number;
  /** Total XLM currently escrowed for challenge bonds. */
  escrowedBondXlm: number;
  /** Minimum XLM required to keep the relayer operational. */
  minWalletXlm: number;
  /** Minimum escrowed bond capacity required to accept challenges. */
  minBondXlm: number;
  /** Unix ms timestamp of the last successful balance check. */
  checkedAt: number;
}

interface HistogramSeries {
  labels: Labels;
  buckets: number[];
  counts: number[];
  sum: number;
  count: number;
}

interface MetricDef {
  name: string;
  help: string;
  type: "gauge" | "counter";
  series: Map<string, Series>;
}

interface HistogramDef {
  name: string;
  help: string;
  type: "histogram";
  buckets: number[];
  series: Map<string, HistogramSeries>;
}

const registry = new Map<string, MetricDef>();
const histogramRegistry = new Map<string, HistogramDef>();

export function setOracleTreasurySnapshot(snapshot: OracleTreasurySnapshot): void {
  latestTreasury = snapshot;
}

function defineHistogram(name: string, help: string, buckets: number[]): HistogramDef {
  const existing = histogramRegistry.get(name);
  if (existing) return existing;
  const def: HistogramDef = { name, help, type: "histogram", buckets, series: new Map() };
  histogramRegistry.set(name, def);
  return def;
}

function labelKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join(",");
}

export const indexerCurrentLedger = define("indexer_current_ledger", "Last ledger the indexer processed.", "gauge");
export const indexerChainHeadLedger = define("indexer_chain_head_ledger", "Latest ledger reported by the chain.", "gauge");
export const indexerLagLedgers = define("indexer_lag_ledgers", "Chain head minus the indexer's current ledger.", "gauge");
export const indexerEventsProcessedTotal = define("indexer_events_processed_total", "Contract events processed.", "counter");
export const indexerErrorsTotal = define("indexer_errors_total", "Indexer errors.", "counter");
export const indexerUnmappedEventsTotal = define("indexer_unmapped_events_total", "Contract events with no handler.", "counter");
export const stellarTxConfirmationSeconds = define("stellar_tx_confirmation_seconds", "Stellar transaction confirmation latency in seconds.", "gauge");

/** Sequence continuity (#215): detected gaps and unresolved critical gaps. */
export const indexerSequenceGapsTotal = define("indexer_sequence_gaps_total", "Ledger sequence gaps detected during ingestion.", "counter");
export const indexerSequenceGapUnresolvedTotal = define("indexer_sequence_gap_unresolved_total", "Ledger sequence gaps that could not be resolved within the retry budget.", "counter");
export const indexerSequenceGapRetriesTotal = define("indexer_sequence_gap_retries_total", "Retry attempts made to fetch missed ledger sequences.", "counter");

/** Drift detection (#436): per-market DB-vs-chain divergence findings. */
export const indexerStateDriftMarketsTotal = define("indexer_state_drift_markets_total", "Markets flagged as drifted between PostgreSQL and Soroban state.", "counter");
export const indexerStateDriftStroops = define("indexer_state_drift_stroops", "Absolute stroop delta observed for a drifted market.", "gauge");

/** Batch backpressure (#439): pending batch count and pause counter. */
export const indexerPendingBatches = define("indexer_pending_batches", "Number of ledger batches currently pending flush.", "gauge");
export const indexerBackpressurePausesTotal = define("indexer_backpressure_pauses_total", "Times RPC polling was paused due to pending batch backpressure.", "counter");

export const pgPoolActiveConnections = define("pg_pool_active_connections", "Number of active connections.", "gauge");
export const pgPoolIdleConnections = define("pg_pool_idle_connections", "Number of idle connections.", "gauge");
export const pgPoolWaitingQueries = define("pg_pool_waiting_queries", "Number of queries waiting for a connection.", "gauge");

export const ipredictTotalSupply = define("ipredict_total_supply", "Total minted IPREDICT tokens.", "gauge");
export const ipredictSupplyCap = define("ipredict_supply_cap", "Maximum supply cap for IPREDICT token.", "gauge");
export const ipredictCirculatingSupply = define("ipredict_circulating_supply", "Circulating supply of IPREDICT tokens.", "gauge");
export const ipredictRewardsDistributedTotal = define("ipredict_rewards_distributed_total", "Cumulative reward tokens distributed.", "counter");

/** Per-contract-event-type ingestion duration histogram, in seconds. */
export const indexerEventIngestionSeconds = defineHistogram(
  "indexer_event_ingestion_seconds",
  "Contract event ingestion duration in seconds, by event type.",
  [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
);

/** Batch size histogram (#439): number of events per flushed batch. */
export const indexerBatchSize = defineHistogram(
  "indexer_batch_size",
  "Number of events contained in each flushed ledger batch.",
  [1, 5, 10, 25, 50, 100, 250, 500, 1000],
);

/** Batch flush latency histogram (#439), in milliseconds. */
export const indexerBatchFlushDurationMs = defineHistogram(
  "indexer_batch_flush_duration_ms",
  "Ledger batch flush duration in milliseconds.",
  [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
);

/** Sets a gauge to `value` for the given labels. */
export function setGauge(def: MetricDef, value: number, labels: Labels = {}): void {
  def.series.set(labelKey(labels), { labels, value });
}

/** Records a drift finding for a market (#436). */
export function recordStateDrift(marketId: string, stroopDelta: number): void {
  incCounter(indexerStateDriftMarketsTotal, 1, { market_id: marketId });
  setGauge(indexerStateDriftStroops, Math.abs(stroopDelta), { market_id: marketId });
}

/** Records a backpressure pause event (#439). */
export function recordBackpressurePause(): void {
  incCounter(indexerBackpressurePausesTotal, 1);
}

/** Records a flushed batch's size and flush latency (#439). */
export function recordBatchFlush(eventCount: number, durationMs: number): void {
  observeHistogram(indexerBatchSize, eventCount);
  observeHistogram(indexerBatchFlushDurationMs, durationMs);
}

function renderTreasuryMetrics(): string {
  const snapshot = latestTreasury;
  if (!snapshot) {
    return (
      '# HELP oracle_treasury_snapshot_available Whether a treasury balance snapshot has been recorded\n' +
      '# TYPE oracle_treasury_snapshot_available gauge\n' +
      'oracle_treasury_snapshot_available 0\n'
    );
  }

/** Records an observation into a histogram for the given labels. */
export function observeHistogram(def: HistogramDef, value: number, labels: Labels = {}): void {
  const key = labelKey(labels);
  let s = def.series.get(key);
  if (!s) {
    s = { labels, buckets: def.buckets, counts: def.buckets.map(() => 0), sum: 0, count: 0 };
    def.series.set(key, s);
  }
  for (let i = 0; i < s.buckets.length; i++) {
    if (value <= s.buckets[i]) s.counts[i]++;
  }
  s.sum += value;
  s.count++;
}

/** Records the ingestion duration (in seconds) for a contract event type. */
export function observeEventIngestion(eventType: string, durationSeconds: number): void {
  observeHistogram(indexerEventIngestionSeconds, durationSeconds, { event_type: eventType });
}

/** Lag is recomputed whenever either input changes. */
export function updateLedgerLag(currentLedger: number, chainHeadLedger: number): void {
  setGauge(indexerCurrentLedger, currentLedger);
  setGauge(indexerChainHeadLedger, chainHeadLedger);
  setGauge(indexerLagLedgers, Math.max(0, chainHeadLedger - currentLedger));
}

/** Records a detected ledger sequence gap (#215). */
export function recordSequenceGap(expected: number, received: number): void {
  incCounter(indexerSequenceGapsTotal, 1, { expected: String(expected), received: String(received) });
}

/** Records a retry attempt to fetch a missed ledger sequence (#215). */
export function recordSequenceGapRetry(sequence: number, attempt: number): void {
  incCounter(indexerSequenceGapRetriesTotal, 1, { sequence: String(sequence), attempt: String(attempt) });
}

/** Records a gap that could not be resolved within the retry budget (#215). */
export function recordSequenceGapUnresolved(sequence: number): void {
  incCounter(indexerSequenceGapUnresolvedTotal, 1, { sequence: String(sequence) });
}

function formatLabels(labels: Labels): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  return `{${keys.map((k) => `${k}="${labels[k].replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
}

function formatHistogram(def: HistogramDef): string[] {
  const lines: string[] = [];
  lines.push(`# HELP ${def.name} ${def.help}`);
  lines.push(`# TYPE ${def.name} histogram`);
  if (def.series.size === 0) {
    for (const b

/* … truncated 754 chars — edit only what you need near the top … */
