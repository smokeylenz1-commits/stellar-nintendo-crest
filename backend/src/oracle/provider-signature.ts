import crypto from 'crypto';

export interface ProviderSubmission {
  marketId: string;
  outcome: string;
  signedAt: number;
  signature: string;
  networkPassphrase?: string;
  contractId?: string;
  nonce?: string;
  submissionId?: string;
}

export interface ReplayCache {
  /**
   * Atomically record a digest for `ttlSeconds`. Returns true if the digest
   * was newly recorded, false if it already existed (replay).
   */
  checkAndSet(digest: string, ttlSeconds: number): Promise<boolean>;
}

/**
 * In-memory fallback replay cache. Suitable for single-process deployments and
 * tests. Production deployments should plug in a Redis-backed implementation
 * using `SET key 1 EX <ttl> NX`.
 */
export class InMemoryReplayCache implements ReplayCache {
  private readonly entries = new Map<string, number>();

  async checkAndSet(digest: string, ttlSeconds: number): Promise<boolean> {
    const now = Date.now();
    const expiresAt = this.entries.get(digest);
    if (expiresAt !== undefined && expiresAt > now) {
      return false;
    }
    this.entries.set(digest, now + ttlSeconds * 1000);
    return true;
  }
}

const FRESHNESS_WINDOW_SECONDS = 300;

let replayCache: ReplayCache = new InMemoryReplayCache();

export function setReplayCache(cache: ReplayCache): void {
  replayCache = cache;
}

export function getReplayCache(): ReplayCache {
  return replayCache;
}

export function challengeFor(
  marketId: string,
  outcome: string,
  signedAt: number,
  networkPassphrase: string,
  contractId: string,
  nonce: string,
): string {
  return `iPredict|oracle|v2|${networkPassphrase}|${contractId}|${marketId}|${outcome}|${signedAt}|${nonce}`;
}

export function verifyProviderSubmission(
  submission: ProviderSubmission,
  secret: string,
  networkPassphrase: string,
  contractId: string,
): Promise<boolean> {
  return verifyProviderSubmissionInternal(submission, secret, networkPassphrase, contractId);
}

async function verifyProviderSubmissionInternal(
  submission: ProviderSubmission,
  secret: string,
  networkPassphrase: string,
  contractId: string,
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - submission.signedAt) > FRESHNESS_WINDOW_SECONDS) {
    return false;
  }

  const nonce = submission.nonce ?? submission.submissionId;
  if (!nonce) {
    return false;
  }

  const challenge = challengeFor(
    submission.marketId,
    submission.outcome,
    submission.signedAt,
    networkPassphrase,
    contractId,
    nonce,
  );

  const expected = crypto
    .createHmac('sha256', secret)
    .update(challenge)
    .digest('hex');

  const provided = Buffer.from(submission.signature, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (
    provided.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(provided, expectedBuf)
  ) {
    return false;
  }

  const digest = crypto.createHash('sha256').update(challenge).digest('hex');
  const fresh = await replayCache.checkAndSet(digest, FRESHNESS_WINDOW_SECONDS);
  if (!fresh) {
    throw new ReplayDetectedError();
  }

  return true;
}

export class ReplayDetectedError extends Error {
  readonly status = 401;
  constructor() {
    super('replay detected');
    this.name = 'ReplayDetectedError';
  }
}

export async function verifyOracleWebhookHmac(
  payload: string,
  signature: string,
  secret: string,
): Promise<boolean> {
  const expected = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');

  const provided = Buffer.from(signature, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (
    provided.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(provided, expectedBuf)
  ) {
    return false;
  }

  const digest = crypto.createHash('sha256').update(payload).digest('hex');
  const fresh = await replayCache.checkAndSet(digest, FRESHNESS_WINDOW_SECONDS);
  if (!fresh) {
    throw new ReplayDetectedError();
  }

  return true;
}
