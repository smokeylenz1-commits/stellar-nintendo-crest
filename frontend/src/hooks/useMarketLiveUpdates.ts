import { useEffect, useRef, useState } from 'react';

export interface Bet {
  id: string;
  marketId: string;
  outcome: 'yes' | 'no';
  amount: number;
  timestamp: number;
}

export interface MarketLiveState {
  bets: Bet[];
  pools: { yes: number; no: number };
  odds: { yes: number; no: number };
  connected: boolean;
}

const INITIAL_STATE: MarketLiveState = {
  bets: [],
  pools: { yes: 0, no: 0 },
  odds: { yes: 0.5, no: 0.5 },
  connected: false,
};

const MAX_BETS = 50;
const BASE_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30000;

interface LiveUpdatePayload {
  bets?: Bet[];
  pools?: { yes: number; no: number };
  odds?: { yes: number; no: number };
}

function dedupeBets(incoming: Bet[], existing: Bet[]): Bet[] {
  const seen = new Set<string>();
  const result: Bet[] = [];
  for (const bet of [...incoming, ...existing]) {
    if (seen.has(bet.id)) continue;
    seen.add(bet.id);
    result.push(bet);
  }
  return result.slice(0, MAX_BETS);
}

export function useMarketLiveUpdates(marketId: string | undefined) {
  const [state, setState] = useState<MarketLiveState>(INITIAL_STATE);
  const attemptRef = useRef(0);

  useEffect(() => {
    if (!marketId) return;

    setState(INITIAL_STATE);
    attemptRef.current = 0;

    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const connect = () => {
      if (disposed || document.hidden) return;

      source = new EventSource(`/api/markets/${marketId}/live`);

      source.onopen = () => {
        attemptRef.current = 0;
        setState((prev) => ({ ...prev, connected: true }));
      };

      source.onmessage = (event) => {
        let payload: LiveUpdatePayload;
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }

        setState((prev) => ({
          ...prev,
          bets: payload.bets ? dedupeBets(payload.bets, prev.bets) : prev.bets,
          pools: payload.pools ?? prev.pools,
          odds: payload.odds ?? prev.odds,
        }));
      };

      source.onerror = () => {
        source?.close();
        source = null;
        setState((prev) => ({ ...prev, connected: false }));

        if (disposed || document.hidden) return;

        const delay = Math.min(
          BASE_RECONNECT_DELAY_MS * 2 ** attemptRef.current,
          MAX_RECONNECT_DELAY_MS,
        );
        attemptRef.current += 1;
        clearReconnectTimer();
        reconnectTimer = setTimeout(connect, delay);
      };
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        clearReconnectTimer();
        source?.close();
        source = null;
        setState((prev) => ({ ...prev, connected: false }));
      } else if (!source && !disposed) {
        attemptRef.current = 0;
        connect();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    connect();

    return () => {
      disposed = true;
      clearReconnectTimer();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      source?.close();
      source = null;
    };
  }, [marketId]);

  return state;
}
