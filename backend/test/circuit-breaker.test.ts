import { describe, it, expect, beforeEach } from 'vitest';
import {
  CircuitBreaker,
  BreakerStore,
  BreakerState,
  TRIP_THRESHOLD,
} from '../src/oracle/circuit-breaker';

/**
 * In-memory store that mimics the atomic `update(mutator)` contract of
 * RedisBreakerStore. The mutator runs synchronously against the latest
 * persisted state, so concurrent callers cannot lose updates.
 */
class InMemoryBreakerStore implements BreakerStore {
  private state: BreakerState | null = null;

  async load(): Promise<BreakerState | null> {
    return this.state ? { ...this.state, losses: [...this.state.losses], trippedMarketIds: [...this.state.trippedMarketIds] } : null;
  }

  async save(state: BreakerState): Promise<void> {
    this.state = { ...state, losses: [...state.losses], trippedMarketIds: [...state.trippedMarketIds] };
  }

  async update(mutator: (current: BreakerState | null) => BreakerState): Promise<BreakerState> {
    const next = mutator(this.state ? { ...this.state, losses: [...this.state.losses], trippedMarketIds: [...this.state.trippedMarketIds] } : null);
    this.state = { ...next, losses: [...next.losses], trippedMarketIds: [...next.trippedMarketIds] };
    return this.state;
  }
}

describe('CircuitBreaker atomic state updates', () => {
  let store: InMemoryBreakerStore;
  let breaker: CircuitBreaker;

  beforeEach(() => {
    store = new InMemoryBreakerStore();
    breaker = new CircuitBreaker(store);
  });

  it('accumulates concurrent losses and trips at TRIP_THRESHOLD', async () => {
    const marketIds = ['m-1', 'm-2'];
    await Promise.all(marketIds.map((id) => breaker.recordLoss(id)));

    const state = await store.load();
    expect(state).not.toBeNull();
    expect(state!.losses.length).toBe(TRIP_THRESHOLD);
    expect(state!.tripped).toBe(true);
    expect(state!.trippedMarketIds.sort()).toEqual(marketIds.sort());
    expect(state!.trippedAt).toBeInstanceOf(Date);
  });

  it('resets the loss streak on a win', async () => {
    await breaker.recordLoss('m-1');
    await breaker.recordWin('m-2');

    const state = await store.load();
    expect(state).not.toBeNull();
    expect(state!.losses).toEqual([]);
    expect(state!.tripped).toBe(false);
  });

  it('supports manual operator reset with audit metadata', async () => {
    await breaker.recordLoss('m-1');
    await breaker.recordLoss('m-2');
    expect((await store.load())!.tripped).toBe(true);

    await breaker.reset('operator-1');

    const state = await store.load();
    expect(state).not.toBeNull();
    expect(state!.tripped).toBe(false);
    expect(state!.losses).toEqual([]);
    expect(state!.resetBy).toBe('operator-1');
    expect(state!.resetAt).toBeInstanceOf(Date);
  });
});
