/**
 * Real-time publish of indexed events to Redis (#33).
 *
 * Called only after the database transaction for an event has committed, so subscribers never
 * see an event that was rolled back. A Redis failure is logged and swallowed, so it cannot block
 * or roll back the indexing transaction.
 *
 * The same committed events are also bridged to WebSocket clients (#211) via a per-market topic
 * so frontend feeds can subscribe to only the markets they care about.
 */

export interface PubSubClient {
  publish(channel: string, message: string): Promise<number>;
}

export interface PublishLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface LedgerEventNotice {
  type: string;
  marketId?: number;
  timestamp: string;
  state: Record<string, unknown>;
}

/** Event types bridged to WebSocket clients (#211). */
export const BROADCAST_EVENT_TYPES = ["bet.placed", "market.resolved", "dispute.created"] as const;

export type BroadcastEventType = (typeof BROADCAST_EVENT_TYPES)[number];

/** Channel name for one topic, `stellar:events:<topic>`. */
export function channelFor(topic: string): string {
  return `stellar:events:${topic}`;
}

/** Redis hash key holding the cached stats for one market, `stellar:market:stats:<marketId>`. */
export function marketStatsKey(marketId: number): string {
  return `stellar:market:stats:${marketId}`;
}

/**
 * Channel name for the WebSocket bridge of one market, `stellar:ws:market:<marketId>`.
 * Clients subscribe to this topic to receive only events for that market.
 */
export function wsMarketChannelFor(marketId: number): string {
  return `stellar:ws:market:${marketId}`;
}

/**
 * Publishes one committed event. Returns `true` when the message was sent, and `false` when the
 * publish failed. It never throws.
 */
export async function publishCommittedEvent(
  client: PubSubClient,
  logger: PublishLogger,
  topic: string,
  notice: LedgerEventNotice,
): Promise<boolean> {
  try {
    await client.publish(channelFor(topic), JSON.stringify(notice));
    return true;
  } catch (err) {
    logger.warn(
      { event: "redis_publish_failed", topic, error: err instanceof Error ? err.message : String(err) },
      "Could not publish indexed event; the database commit is unaffected",
    );
    return false;
  }
}

/** Minimal Redis surface needed to invalidate a cached market stats hash. */
export interface CacheClient {
  del(...keys: string[]): Promise<number>;
}

/**
 * Invalidates the cached market stats hash after a new bet has been committed (#241). The next
 * market odds query will miss the cache, fall back to the database, and repopulate the hash.
 *
 * Like {@link publishCommittedEvent}, a Redis failure is logged and swallowed so it cannot block
 * or roll back the indexing transaction.
 */
export async function invalidateMarketStats(
  client: CacheClient,
  logger: PublishLogger,
  marketId: number,
): Promise<boolean> {
  try {
    await client.del(marketStatsKey(marketId));
    return true;
  } catch (err) {
    logger.warn(
      { event: "redis_cache_invalidate_failed", marketId, error: err instanceof Error ? err.message : String(err) },
      "Could not invalidate cached market stats; the database commit is unaffected",
    );
    return false;
  }
}

/**
 * Minimal Redis Pub/Sub surface needed by the SSE live-market bridge (#397).
 * A single shared subscriber connection multiplexes all market channels.
 */
export interface PubSubSubscriber {
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(event: "message", listener: (channel: string, message: string) => void): unknown;
  removeListener(event: "message", listener: (channel: string, message: string) => void): unknown;
}

/** Payload forwarded to SSE clients for a market. */
export interface MarketLivePayload {
  bets: unknown;
  pools: unknown;
  odds: unknown;
}

export type MarketLiveListener = (payload: MarketLivePayload, eventId: string) => void;

/**
 * Shared Redis Pub/Sub multiplexer for the SSE endpoint (#397).
 *
 * One Redis subscriber connection is shared across every connected SSE client. Each market
 * channel is subscribed once and unsubscribed as soon as its last listener disconnects, so no
 * listener or subscription leaks accumulate.
 */
export class MarketLiveMultiplexer {
  private readonly listeners = new Map<number, Set<MarketLiveListener>>();
  private readonly onMessage = (channel: string, message: string): void => {
    const marketId = this.marketIdForChannel(channel);
    if (marketId === null) return;
    const set = this.listeners.get(marketId);
    if (!set || set.size === 0) return;
    let payload: MarketLivePayload;
    try {
      payload = JSON.parse(message) as MarketLivePayload;
    } catch {
      return;
    }
    const eventId = `${marketId}:${Date.now()}`;
    for (const listener of set) {
      try {
        listener(payload, eventId);
      } catch {
        // A failing listener must not break delivery to other clients.
      }
    }
  };

  constructor(private readonly subscriber: PubSubSubscriber) {
    this.subscriber.on("message", this.onMessage);
  }

  private marketIdForChannel(channel: string): number | null {
    const prefix = "stellar:ws:market:";
    if (!channel.startsWith(prefix)) return null;
    const id = Number(channel.slice(prefix.length));
    return Number.isFinite(id) ? id : null;
  }

  /**
   * Registers a listener for a market, subscribing to its Redis channel on first use.
   * Returns an unsubscribe function that removes the listener and unsubscribes from Redis
   * when the last listener for that market leaves.
   */
  async subscribe(marketId: number, listener: MarketLiveListener): Promise<() => void> {
    let set = this.listeners.get(marketId);
    if (!set) {
      set = new Set();
      this.listeners.set(marketId, set);
      await this.subscriber.subscribe(wsMarketChannelFor(marketId));
    }
    set.add(listener);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.listeners.get(marketId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(marketId);
        void this.subscriber.unsubscribe(wsMarketChannelFor(marketId)).catch(() => undefined);
      }
    };
  }

  /** Detaches the shared message handler (used on shutdown). */
  close(): void {
    this.subscriber.removeListener("message", this.onMessage);
    this.listeners.clear();
  }
}
