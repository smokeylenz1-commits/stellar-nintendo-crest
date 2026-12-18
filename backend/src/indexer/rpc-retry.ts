/**
 * Jittered exponential backoff retry for Soroban RPC calls (#208).
 *
 * On a 429 or 503, or on a connection error, the call is retried after
 * `min(MAX, BASE * FACTOR^attempt)` scaled by a ±JITTER band. Each attempt is
 * logged with its context and reported to metrics so retries and sleep time
 * are observable. Once a healthy response returns, the caller resumes its
 * normal polling interval.
 *
 * Endpoint failover (#440): an ordered list of Soroban RPC endpoints can be
 * supplied (comma-separated `SOROBAN_RPC_URLS`). Retryable failures fail over
 * to the next endpoint, and an endpoint that fails 3 times consecutively is
 * quarantined for a cooldown (default 60s) until `getHealth` succeeds.
 */

export const BASE_DELAY_MS = 500;
export const MAX_DELAY_MS = 10_000;
export const BACKOFF_FACTOR = 1.5;
export const JITTER_RATIO = 0.2;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

export const DEFAULT_QUARANTINE_COOLDOWN_MS = 60_000;
export const DEFAULT_FAILURE_THRESHOLD = 3;

/**
 * Jittered exponential backoff: `min(MAX, BASE * FACTOR^attempt)` with a
 * ±`JITTER_RATIO` band applied so concurrent clients spread their retries.
 */
export function backoffDelay(
  attempt: number,
  random: () => number = Math.random,
  base = BASE_DELAY_MS,
  max = MAX_DELAY_MS,
  factor = BACKOFF_FACTOR,
  jitter = JITTER_RATIO,
): number {
  const ceiling = Math.min(max, base * factor ** attempt);
  const spread = ceiling * jitter;
  const offset = (random() * 2 - 1) * spread;
  return Math.max(0, Math.floor(ceiling + offset));
}

export class RpcHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Connection-level failures (drops, resets, timeouts) that should be retried. */
export function isConnectionError(err: unknown): boolean {
  if (err instanceof RpcHttpError) return false;
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: string }).code;
  if (code && ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND"].includes(code)) {
    return true;
  }
  return /socket hang up|network|connection|timeout|fetch failed/i.test(err.message);
}

/** True when the error is a retryable RPC failure (429/502/503/504 or connection error). */
export function isRetryableRpcError(err: unknown): boolean {
  return (err instanceof RpcHttpError && RETRYABLE_STATUS.has(err.status)) || isConnectionError(err);
}

/**
 * Parse a comma-separated `SOROBAN_RPC_URLS` value into an ordered, de-duplicated
 * list of endpoints. Falls back to `fallbackUrl` when the list is empty.
 */
export function parseRpcEndpoints(raw: string | undefined, fallbackUrl?: string): string[] {
  const seen = new Set<string>();
  const endpoints: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const url = part.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    endpoints.push(url);
  }
  if (endpoints.length === 0 && fallbackUrl) {
    endpoints.push(fallbackUrl);
  }
  return endpoints;
}

export interface RpcRetryMetrics {
  recordRetry(label: string, attempt: number, delayMs: number): void;
  recordBackoffSleep(label: string, delayMs: number): void;
  recordFailover?(from: string, to: string): void;
  recordActiveEndpoint?(endpoint: string): void;
}

export interface RpcRetryDeps {
  sleep(ms: number): Promise<void>;
  random?: () => number;
  log(fields: Record<string, unknown>, message: string): void;
  metrics?: RpcRetryMetrics;
  maxAttempts?: number;
  now?: () => number;
}

interface EndpointState {
  url: string;
  consecutiveFailures: number;
  quarantinedUntil: number;
}

/**
 * Ordered Soroban RPC endpoint pool with failover and unhealthy-node quarantine.
 */
export class RpcEndpointPool {
  private readonly states: EndpointState[];
  private activeIndex = 0;

  constructor(
    endpoints: string[],
    private readonly options: {
      failureThreshold?: number;
      cooldownMs?: number;
      now?: () => number;
    } = {},
  ) {
    if (endpoints.length === 0) {
      throw new Error("RpcEndpointPool requires at least one endpoint");
    }
    this.states = endpoints.map((url) => ({ url, consecutiveFailures: 0, quarantinedUntil: 0 }));
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private get failureThreshold(): number {
    return this.options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  }

  private get cooldownMs(): number {
    return this.options.cooldownMs ?? DEFAULT_QUARANTINE_COOLDOWN_MS;
  }

  get activeEndpoint(): string {
    return this.states[this.activeIndex].url;
  }

  /** Endpoints eligible for use right now (not quarantined, or cooldown elapsed). */
  availableEndpoints(): string[] {
    const now = this.now();
    const available = this.states.filter((s) => s.quarantinedUntil <= now).map((s) => s.url);
    return available.length > 0 ? available : this.states.map((s) => s.url);
  }

  /** Record a successful call against `url`, clearing its failure streak. */
  recordSuccess(url: string): void {
    const state = this.states.find((s) => s.url === url);
    if (!state) return;
    state.consecutiveFailures = 0;
    state.quarantinedUntil = 0;
    const idx = this.states.indexOf(state);
    if (idx !== -1) this.activeIndex = idx;
  }

  /** Record a retryable failure; quarantine the endpoint after the threshold. */
  recordFailure(url: string): void {
    const state = this.states.find((s) => s.url === url);
    if (!state) return;
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= this.failureThreshold) {
      state.quarantinedUntil = this.now() + this.cooldownMs;
    }
  }

  /**
   * Pick the next endpoint after a failure, preferring the next available one
   * in priority order. Returns the chosen URL and whether it changed.
   */
  nextEndpoint(failedUrl: string): { url: string; changed: boolean } {
    const available = this.availableEndpoints();
    const failedIdx = available.indexOf(failedUrl);
    const nextUrl =
      failedIdx === -1
        ? available[0]
        : available[(failedIdx + 1) % available.length];
    const changed = nextUrl !== failedUrl;
    const nextStateIdx = this.states.findIndex((s) => s.url === nextUrl);
    if (nextStateIdx !== -1) this.activeIndex = nextStateIdx;
    return { url: nextUrl, changed };
  }

  /**
   * Attempt to promote a quarantined endpoint back to primary once its cooldown
   * has elapsed and `getHealth` reports it healthy.
   */
  async maybeRecoverPrimary(
    getHealth: (url: string) => Promise<boolean>,
  ): Promise<boolean> {
    const now = this.now();
    for (let i = 0; i < this.states.length; i++) {
      const state = this.states[i];
      if (state.quarantinedUntil === 0 || state.quarantinedUntil > now) continue;
      try {
        if (await getHealth(state.url)) {
          state.consecutiveFailures = 0;
          state.quarantinedUntil = 0;
          this.activeIndex = i;
          return true;
        }
      } catch {
        // still unhealthy; keep quarantined
      }
    }
    return false;
  }
}

/**
 * Calls `request` until it succeeds, a non-retryable error occurs, or attempts run out.
 * Retryable statuses (429/502/503/504) and connection errors trigger backoff instead of throwing.
 * When `deps.endpoints` is provided, retryable failures fail over across the pool.
 */
export async function withRpcRetry<T>(
  label: string,
  request: (endpoint?: string) => Promise<T>,
  deps: RpcRetryDeps & { endpoints?: RpcEndpointPool },
): Promise<T> {
  const maxAttempts = deps.maxAttempts ?? 6;
  const pool = deps.endpoints;
  let currentEndpoint = pool?.activeEndpoint;
  if (pool && currentEndpoint) {
    deps.metrics?.recordActiveEndpoint?.(currentEndpoint);
  }
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await request(currentEndpoint);
      if (pool && currentEndpoint) pool.recordSuccess(currentEndpoint);
      return result;
    } catch (err) {
      const retryable = isRetryableRpcError(err);
      if (pool && currentEndpoint && retryable) {
        pool.recordFailure(currentEndpoint);
      }
      if (!retryable || attempt + 1 >= maxAttempts) {
        throw err;
      }
      if (pool && currentEndpoint) {
        const { url: nextUrl, changed } = pool.nextEndpoint(currentEndpoint);
        if (changed) {
          deps.metrics?.recordFailover?.(currentEndpoint, nextUrl);
          deps.metrics?.recordActiveEndpoint?.(nextUrl);
          deps.log(
            { event: "rpc_failover", call: label, from: currentEndpoint, to: nextUrl },
            "Soroban RPC endpoint failed; failing over to next endpoint",
          );
          currentEndpoint = nextUrl;
        }
      }
      const delay = backoffDelay(attempt, deps.random);
      const status = err instanceof RpcHttpError ? err.status : undefined;
      deps.metrics?.recordRetry(label, attempt + 1, delay);
      deps.log(
        { event: "rpc_retry", call: label, attempt: attempt + 1, delayMs: delay, status },
        "Soroban RPC call failed; backing off before retry",
      );
      deps.metrics?.recordBackoffSleep(label, delay);
      await deps.sleep(delay);
    }
  }
}
