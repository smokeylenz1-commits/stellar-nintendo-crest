import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMarketLiveUpdates } from './useMarketLiveUpdates';

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }

  emitMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitError() {
    this.onerror?.();
  }
}

describe('useMarketLiveUpdates', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', MockEventSource);
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('deduplicates replayed bets by id', () => {
    const { result } = renderHook(() => useMarketLiveUpdates('1'));
    const source = MockEventSource.instances[0];

    act(() => {
      source.emitMessage({
        bets: [{ id: 'b1', marketId: '1', outcome: 'yes', amount: 10, timestamp: 1 }],
      });
    });
    act(() => {
      source.emitMessage({
        bets: [
          { id: 'b1', marketId: '1', outcome: 'yes', amount: 10, timestamp: 1 },
          { id: 'b2', marketId: '1', outcome: 'no', amount: 5, timestamp: 2 },
        ],
      });
    });

    expect(result.current.bets.map((b) => b.id)).toEqual(['b1', 'b2']);
  });

  it('resets state when marketId changes', () => {
    const { result, rerender } = renderHook(
      ({ marketId }) => useMarketLiveUpdates(marketId),
      { initialProps: { marketId: '1' } },
    );
    const first = MockEventSource.instances[0];

    act(() => {
      first.emitMessage({
        bets: [{ id: 'b1', marketId: '1', outcome: 'yes', amount: 10, timestamp: 1 }],
        odds: { yes: 0.7, no: 0.3 },
      });
    });
    expect(result.current.bets).toHaveLength(1);

    rerender({ marketId: '2' });

    expect(result.current.bets).toEqual([]);
    expect(result.current.odds).toEqual({ yes: 0.5, no: 0.5 });
    expect(first.closed).toBe(true);
  });

  it('cleans up exponential backoff timer on unmount', () => {
    const { unmount } = renderHook(() => useMarketLiveUpdates('1'));
    const source = MockEventSource.instances[0];

    act(() => {
      source.emitError();
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
