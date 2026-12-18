import {
  ipredictTotalSupply,
  ipredictSupplyCap,
  ipredictCirculatingSupply,
  ipredictRewardsDistributedTotal,
  setGauge,
  incCounter,
} from "./metrics";

export const IPREDICT_MAX_CAP = 100_000_000;

export function updateTokenSupplyMetrics(circulating: number, totalMinted: number): void {
  setGauge(ipredictSupplyCap, IPREDICT_MAX_CAP);
  setGauge(ipredictTotalSupply, totalMinted);
  setGauge(ipredictCirculatingSupply, circulating);
}

export function recordTokenRewardDistribution(amount: number, category: "winner" | "loser" | "referrer"): void {
  incCounter(ipredictRewardsDistributedTotal, amount, { category });
}

export type TokenEventKind = "transfer" | "mint" | "burn";

export interface RawTokenEvent {
  topics: string[];
  value?: string;
  contractId?: string;
  ledger?: number;
  txHash?: string;
  marketId?: string | null;
}

export interface DecodedTokenEvent {
  kind: TokenEventKind;
  from: string | null;
  to: string | null;
  amount: bigint;
  marketId: string | null;
  ledger: number | null;
  txHash: string | null;
}

/**
 * Decode a SAC-style token event emitted by the IPREDICT token contract.
 *
 * SAC token events use the topic layout:
 *   transfer: ["transfer", from, to]
 *   mint:     ["mint", admin, to]
 *   burn:     ["burn", from, admin]
 * The amount is carried in the event value as a base-unit integer string.
 * Returns null for unrelated topics or malformed payloads so the indexer can
 * skip them without aborting the batch.
 */
export function decodeTokenEvent(event: RawTokenEvent): DecodedTokenEvent | null {
  const topics = event.topics ?? [];
  if (topics.length < 3) return null;

  const topic = topics[0]?.toLowerCase();
  if (topic !== "transfer" && topic !== "mint" && topic !== "burn") return null;

  const from = topics[1] || null;
  const to = topics[2] || null;
  if (topic === "transfer" && (!from || !to)) return null;
  if (topic === "mint" && !to) return null;
  if (topic === "burn" && !from) return null;

  let amount: bigint;
  try {
    amount = BigInt(event.value ?? "0");
  } catch {
    return null;
  }
  if (amount < 0n) return null;

  return {
    kind: topic,
    from: topic === "mint" ? null : from,
    to: topic === "burn" ? null : to,
    amount,
    marketId: event.marketId ?? null,
    ledger: event.ledger ?? null,
    txHash: event.txHash ?? null,
  };
}

export interface TokenTransferRow {
  kind: TokenEventKind;
  from_wallet: string | null;
  to_wallet: string | null;
  amount: string;
  market_id: string | null;
  ledger: number | null;
  tx_hash: string | null;
}

/**
 * Map a decoded token event to a `token_transfers` ledger row. Mint events are
 * attributed to the recipient wallet and carry the associated market ID.
 */
export function toTokenTransferRow(event: DecodedTokenEvent): TokenTransferRow {
  return {
    kind: event.kind,
    from_wallet: event.from,
    to_wallet: event.to,
    amount: event.amount.toString(),
    market_id: event.marketId,
    ledger: event.ledger,
    tx_hash: event.txHash,
  };
}

export interface TokenVelocitySnapshot {
  ledger: number;
  minted: string;
  burned: string;
  transferred: string;
  netSupply: string;
}

const velocitySnapshots: TokenVelocitySnapshot[] = [];
const MAX_VELOCITY_SNAPSHOTS = 1000;

let totalMinted = 0n;
let totalBurned = 0n;
let totalTransferred = 0n;

/**
 * Apply a decoded token event to the in-memory circulation counters and record
 * a velocity snapshot for the event's ledger. Mint/burn events adjust the
 * circulating supply gauges exposed via `/metrics`.
 */
export function recordTokenEvent(event: DecodedTokenEvent): void {
  if (event.kind === "mint") {
    totalMinted += event.amount;
  } else if (event.kind === "burn") {
    totalBurned += event.amount;
  } else {
    totalTransferred += event.amount;
  }

  const circulating = totalMinted - totalBurned;
  updateTokenSupplyMetrics(Number(circulating), Number(totalMinted));

  if (event.ledger !== null) {
    velocitySnapshots.push({
      ledger: event.ledger,
      minted: totalMinted.toString(),
      burned: totalBurned.toString(),
      transferred: totalTransferred.toString(),
      netSupply: circulating.toString(),
    });
    if (velocitySnapshots.length > MAX_VELOCITY_SNAPSHOTS) {
      velocitySnapshots.shift();
    }
  }
}

export function getTokenVelocitySnapshots(): TokenVelocitySnapshot[] {
  return velocitySnapshots.slice();
}

export function getTokenCirculationTotals(): { minted: bigint; burned: bigint; transferred: bigint; circulating: bigint } {
  return {
    minted: totalMinted,
    burned: totalBurned,
    transferred: totalTransferred,
    circulating: totalMinted - totalBurned,
  };
}
