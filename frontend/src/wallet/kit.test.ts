import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AppErrorType } from '../types/errors';

const mockGetNetwork = vi.fn();
const mockGetAddress = vi.fn();
const mockSignTransaction = vi.fn();
const mockSetWallet = vi.fn();
const mockOpenModal = vi.fn();

vi.mock('@creit.tech/stellar-wallets-kit', () => ({
  StellarWalletsKit: {
    init: vi.fn(),
    setWallet: (...args: unknown[]) => mockSetWallet(...args),
    openModal: (...args: unknown[]) => mockOpenModal(...args),
    getAddress: (...args: unknown[]) => mockGetAddress(...args),
    signTransaction: (...args: unknown[]) => mockSignTransaction(...args),
    getNetwork: (...args: unknown[]) => mockGetNetwork(...args),
  },
  Networks: { PUBLIC: 'Public Global Stellar Network ; September 2015', TESTNET: 'Test SDF Network ; September 2015' },
  WalletNetwork: { PUBLIC: 'PUBLIC', TESTNET: 'TESTNET' },
}));

vi.mock('@creit.tech/stellar-wallets-kit/modules/freighter.module', () => ({
  FreighterModule: class {},
}));
vi.mock('@creit.tech/stellar-wallets-kit/modules/lobstr.module', () => ({
  LobstrModule: class {},
}));
vi.mock('@creit.tech/stellar-wallets-kit/modules/wallet-connect.module', () => ({
  WalletConnectModule: class {},
}));

vi.mock('../config/network', () => ({
  NETWORK: {
    name: 'TESTNET',
    passphrase: 'Test SDF Network ; September 2015',
  },
}));

import { WalletError, connectKit, signWithKit } from './kit';

describe('WalletError', () => {
  it('is an instance of Error with structured metadata', () => {
    const err = new WalletError(AppErrorType.WALLET, 'boom', 'extra');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(WalletError);
    expect(err.type).toBe(AppErrorType.WALLET);
    expect(err.details).toBe('extra');
    expect(err.message).toBe('boom');
    expect(err.stack).toBeTruthy();
  });
});

describe('connectKit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('throws WalletError when wallet is not installed', async () => {
    mockOpenModal.mockRejectedValueOnce(new Error('Wallet not installed'));
    await expect(connectKit()).rejects.toBeInstanceOf(WalletError);
    await expect(connectKit()).rejects.toMatchObject({ type: AppErrorType.WALLET });
  });

  it('throws WalletError when user rejects connection', async () => {
    mockOpenModal.mockRejectedValueOnce(new Error('User rejected the request'));
    await expect(connectKit()).rejects.toBeInstanceOf(WalletError);
  });

  it('throws network mismatch WalletError when wallet network differs from app', async () => {
    mockOpenModal.mockResolvedValueOnce(undefined);
    mockGetAddress.mockResolvedValueOnce({ address: 'GABC' });
    mockGetNetwork.mockResolvedValueOnce({ network: 'PUBLIC', networkPassphrase: 'Public Global Stellar Network ; September 2015' });
    await expect(connectKit()).rejects.toMatchObject({
      type: AppErrorType.WALLET,
      message: expect.stringContaining('TESTNET'),
    });
  });
});

describe('signWithKit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('throws WalletError when user rejects signing', async () => {
    mockSignTransaction.mockRejectedValueOnce(new Error('User declined access'));
    await expect(signWithKit('XDR')).rejects.toBeInstanceOf(WalletError);
  });

  it('throws network mismatch WalletError before signing', async () => {
    mockGetNetwork.mockResolvedValueOnce({ network: 'PUBLIC', networkPassphrase: 'Public Global Stellar Network ; September 2015' });
    await expect(signWithKit('XDR')).rejects.toMatchObject({
      type: AppErrorType.WALLET,
      message: expect.stringContaining('TESTNET'),
    });
    expect(mockSignTransaction).not.toHaveBeenCalled();
  });
});
