import crypto from 'crypto';
import {
  challengeFor,
  verifyProviderSubmission,
  verifyOracleWebhookHmac,
  setReplayCache,
  InMemoryReplayCache,
  ReplayDetectedError,
} from '../src/oracle/provider-signature';

const SECRET = 'test-secret';
const TESTNET = 'Test SDF Network ; September 2015';
const MAINNET = 'Public Global Stellar Network ; September 2015';
const CONTRACT = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';

function sign(challenge: string): string {
  return crypto.createHmac('sha256', SECRET).update(challenge).digest('hex');
}

describe('provider-signature', () => {
  beforeEach(() => {
    setReplayCache(new InMemoryReplayCache());
  });

  it('includes network, contract, and nonce in challengeFor', () => {
    const challenge = challengeFor('1', 'yes', 1000, TESTNET, CONTRACT, 'nonce-1');
    expect(challenge).toContain(TESTNET);
    expect(challenge).toContain(CONTRACT);
    expect(challenge).toContain('nonce-1');
  });

  it('rejects a Testnet signature on Mainnet (domain separation)', async () => {
    const signedAt = Math.floor(Date.now() / 1000);
    const nonce = 'nonce-cross-network';
    const testnetChallenge = challengeFor('1', 'yes', signedAt, TESTNET, CONTRACT, nonce);
    const signature = sign(testnetChallenge);

    const ok = await verifyProviderSubmission(
      { marketId: '1', outcome: 'yes', signedAt, signature, nonce },
      SECRET,
      MAINNET,
      CONTRACT,
    );
    expect(ok).toBe(false);
  });

  it('rejects a replayed provider submission within the freshness window', async () => {
    const signedAt = Math.floor(Date.now() / 1000);
    const nonce = 'nonce-replay';
    const challenge = challengeFor('1', 'yes', signedAt, TESTNET, CONTRACT, nonce);
    const signature = sign(challenge);
    const submission = { marketId: '1', outcome: 'yes', signedAt, signature, nonce };

    await expect(
      verifyProviderSubmission(submission, SECRET, TESTNET, CONTRACT),
    ).resolves.toBe(true);

    await expect(
      verifyProviderSubmission(submission, SECRET, TESTNET, CONTRACT),
    ).rejects.toBeInstanceOf(ReplayDetectedError);
  });

  it('rejects a replayed webhook payload', async () => {
    const payload = JSON.stringify({ marketId: '1', outcome: 'yes' });
    const signature = sign(payload);

    await expect(verifyOracleWebhookHmac(payload, signature, SECRET)).resolves.toBe(true);
    await expect(verifyOracleWebhookHmac(payload, signature, SECRET)).rejects.toBeInstanceOf(
      ReplayDetectedError,
    );
  });
});
