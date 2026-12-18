import {
  StellarWalletsKit,
  WalletNetwork,
  FreighterModule,
  xBullModule,
  AlbedoModule,
  LobstrModule,
  WalletConnectModule,
} from '@creit.tech/stellar-wallets-kit';
import { NETWORK } from '../config/network';
import { AppErrorType } from '../types/errors';

export class WalletError extends Error {
  type: AppErrorType;
  details?: string;

  constructor(type: AppErrorType, message: string, details?: string) {
    super(message);
    this.name = 'WalletError';
    this.type = type;
    this.details = details;
    Object.setPrototypeOf(this, WalletError.prototype);
  }
}

export const WALLET_ID_MAP: Record<string, string> = {
  freighter: 'freighter',
  xbull: 'xbull',
  albedo: 'albedo',
  lobstr: 'lobstr',
  walletconnect: 'walletconnect',
};

const kit = new StellarWalletsKit({
  network: NETWORK.name === 'mainnet' ? WalletNetwork.PUBLIC : WalletNetwork.TESTNET,
  selectedWalletId: WALLET_ID_MAP.freighter,
  modules: [
    new FreighterModule(),
    new xBullModule(),
    new AlbedoModule(),
    new LobstrModule(),
    new WalletConnectModule({
      projectId: import.meta.env.VITE_WALLETCONNECT_PROJECT_ID ?? '',
      name: 'Stellar Market',
      description: 'Stellar prediction market',
      url: window.location.origin,
      icons: [],
    }),
  ],
});

const EXPECTED_PASSPHRASE =
  NETWORK.name === 'mainnet'
    ? 'Public Global Stellar Network ; September 2015'
    : 'Test SDF Network ; September 2015';

function assertNetworkMatch(walletPassphrase?: string): void {
  if (!walletPassphrase) return;
  if (walletPassphrase !== EXPECTED_PASSPHRASE) {
    throw new WalletError(
      AppErrorType.WALLET,
      `Wallet network mismatch: please switch your wallet to ${NETWORK.name} to continue.`,
      `Expected passphrase "${EXPECTED_PASSPHRASE}" but wallet reported "${walletPassphrase}".`,
    );
  }
}

export async function connectKit(walletId: string): Promise<string> {
  const mappedId = WALLET_ID_MAP[walletId];
  if (!mappedId) {
    throw new WalletError(AppErrorType.WALLET, `Unsupported wallet: ${walletId}`);
  }

  try {
    kit.setWallet(mappedId);
    const { address } = await kit.getAddress();
    if (!address) {
      throw new WalletError(AppErrorType.WALLET, 'Wallet did not return an address.');
    }
    return address;
  } catch (err) {
    if (err instanceof WalletError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/not installed|not available|no module/i.test(message)) {
      throw new WalletError(
        AppErrorType.WALLET,
        `Wallet "${walletId}" is not installed. Please install the extension and try again.`,
        message,
      );
    }
    if (/reject|denied|cancel/i.test(message)) {
      throw new WalletError(
        AppErrorType.WALLET,
        'Connection request was rejected by the user.',
        message,
      );
    }
    throw new WalletError(AppErrorType.WALLET, 'Failed to connect wallet.', message);
  }
}

export async function signWithKit(xdr: string, address: string): Promise<string> {
  try {
    const { signedTxXdr } = await kit.signTransaction(xdr, {
      address,
      networkPassphrase: EXPECTED_PASSPHRASE,
    });
    if (!signedTxXdr) {
      throw new WalletError(AppErrorType.WALLET, 'Wallet did not return a signed transaction.');
    }
    return signedTxXdr;
  } catch (err) {
    if (err instanceof WalletError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/passphrase|network/i.test(message)) {
      assertNetworkMatch(message);
      throw new WalletError(
        AppErrorType.WALLET,
        `Wallet network mismatch: please switch your wallet to ${NETWORK.name} to continue.`,
        message,
      );
    }
    if (/reject|denied|cancel/i.test(message)) {
      throw new WalletError(
        AppErrorType.WALLET,
        'Transaction signature was rejected by the user.',
        message,
      );
    }
    throw new WalletError(AppErrorType.WALLET, 'Failed to sign transaction.', message);
  }
}

export { kit };
