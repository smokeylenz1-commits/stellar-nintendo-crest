/**
 * Circuit breaker for auto-submissions (#42).
 *
 * Counts submissions that were disputed or overturned. Two losses inside 24 hours, without a
 * win in between, trip the breaker. A tripped breaker blocks auto-submission until an operator
 * resets it, and raises a high-severity alert. State lives in a store so it survives restarts;
 * Redis is the intended store.
 */

export const TRIP_THRESHOLD = 2;
export const WINDOW_MS = 24 * 60 * 60 * 1000;

export interface BreakerState {
  tripped: boolean;
  /** Timestamps (ms) of recent losses, oldest first. */
  losses: number[];
  /** Audit metadata: when the breaker tripped, if it has. */
  trippedAt?: number;
  /** Audit metadata: market ids that contributed to the trip. */
  trippedMarketIds?: string[];
  /** Audit metadata: operator who reset the breaker. */
  resetBy?: string;
  /** Audit metadata: when the breaker was last reset. */
  resetAt?: number;
}

export interface BreakerStore {
  load(): Promise<BreakerState>;
  save(state: BreakerState): Promise<void>;
  /**
   * Atomically read-modify-write the breaker state. Implementations must serialize concurrent
   * updates (e.g. Redis Lua script or optimistic CAS) so no update is lost.
   */
  update(mutator: (state: BreakerState) => BreakerState): Promise<BreakerState>;
}

export interface BreakerDeps {
  store: BreakerStore;
  alertOps(message: string): Promise<void>;
  now?: () => number;
  marketId?: string;
}

/** Minimal Redis client surface needed by RedisBreakerStore. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

const EMPTY_STATE: BreakerState = { tripped: false, losses: [] };

function normalize(raw: string | null): BreakerState {
  if (!raw) return { ...EMPTY_STATE, losses: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<BreakerState>;
    return {
      tripped: Boolean(parsed.tripped),
      losses: Array.isArray(parsed.losses) ? parsed.losses : [],
      trippedAt: parsed.trippedAt,
      trippedMarketIds: parsed.trippedMarketIds,
      resetBy: parsed.resetBy,
      resetAt: parsed.resetAt,
    };
  } catch {
    return { ...EMPTY_STATE, losses: [] };
  }
}

/**
 * Redis-backed store. `update` uses a Lua script to perform the read-modify-write atomically
 * inside Redis, so concurrent workers cannot overwrite each other's losses.
 */
export class RedisBreakerStore implements BreakerStore {
  constructor(
    private readonly redis: RedisLike,
    private readonly key = 'oracle:circuit-breaker',
  ) {}

  async load(): Promise<BreakerState> {
    return normalize(await this.redis.get(this.key));
  }

  async save(state: BreakerState): Promise<void> {
    await this.redis.set(this.key, JSON.stringify(state));
  }

  async update(mutator: (state: BreakerState) => BreakerState): Promise<BreakerState> {
    // Optimistic CAS loop: read, compute, then compare-and-set via Lua so a concurrent writer
    // forces a retry instead of silently clobbering state.
    for (let attempt = 0; attempt < 32; attempt++) {
      const currentRaw = await this.redis.get(this.key);
      const current = normalize(currentRaw);
      const next = mutator(current);
      const nextRaw = JSON.stringify(next);
      const applied = await this.redis.eval(
        CAS_SCRIPT,
        1,
        this.key,
        currentRaw ?? '',
        nextRaw,
      );
      if (applied === 1 || applied === '1') return next;
    }
    throw new Error('RedisBreakerStore.update: too many concurrent CAS retries');
  }
}

const CAS_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if (current == false) then current = '' end
if (current == ARGV[1]) then
  redis.call('SET', KEYS[1], ARGV[2])
  return 1
end
return 0
`;

/** Whether auto-submissions may run right now. */
export async function canAutoSubmit(deps: BreakerDeps): Promise<boolean> {
  return !(await deps.store.load()).tripped;
}

/** Records a lost submission and trips the breaker when the threshold is reached. */
export async function recordLoss(deps: BreakerDeps): Promise<BreakerState> {
  const now = (deps.now ?? Date.now)();
  let justTripped = false;
  const next = await deps.store.update((state) => {
    const losses = [...state.losses, now].filter((t) => now - t <= WINDOW_MS);
    const tripped = state.tripped || losses.length >= TRIP_THRESHOLD;
    justTripped = tripped && !state.tripped;
    const marketIds = deps.marketId
      ? [...(state.trippedMarketIds ?? []), deps.marketId]
      : state.trippedMarketIds;
    return {
      ...state,
      tripped,
      losses,
      trippedAt: justTripped ? now : state.trippedAt,
      trippedMarketIds: justTripped ? marketIds : state.trippedMarketIds,
    };
  });
  if (justTripped) {
    try {
      await deps.alertOps(
        `Auto-submission circuit breaker tripped: ${next.losses.length} losses within 24 hours. Manual reset required.`,
      );
    } catch {
      // Alerting failure must not revert the persisted tripped state.
    }
  }
  return next;
}

/** Records a won or upheld submission. A win clears the streak of losses. */
export async function recordWin(deps: BreakerDeps): Promise<BreakerState> {
  return deps.store.update((state) => ({ ...state, losses: [] }));
}

/** Operator action. Re-enables auto-submission after a trip. */
export async function resetBreaker(
  store: BreakerStore,
  resetBy?: string,
  now: () => number = Date.now,
): Promise<void> {
  await store.update((state) => ({
    ...state,
    tripped: false,
    losses: [],
    resetBy,
    resetAt: now(),
  }));
}
