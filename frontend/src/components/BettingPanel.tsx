import React, { useEffect, useState } from 'react';
import { getXlmBalance } from '../services/soroban';

interface BettingPanelProps {
  marketId: string;
  walletAddress?: string;
  onPlaceBet?: (amount: number) => void;
}

export const BettingPanel: React.FC<BettingPanelProps> = ({
  marketId,
  walletAddress,
  onPlaceBet,
}) => {
  const [balance, setBalance] = useState<number | null>(null);
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [loadingBalance, setLoadingBalance] = useState(false);
  const [amount, setAmount] = useState('');

  const loadBalance = async (signal?: AbortSignal) => {
    if (!walletAddress) {
      setBalance(null);
      setBalanceError(null);
      return;
    }

    setLoadingBalance(true);
    setBalanceError(null);

    try {
      const result = await getXlmBalance(walletAddress, signal);
      if (signal?.aborted) return;
      setBalance(result);
    } catch (err) {
      if (signal?.aborted) return;
      setBalance(null);
      setBalanceError('Unable to load balance');
    } finally {
      if (!signal?.aborted) {
        setLoadingBalance(false);
      }
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    loadBalance(controller.signal);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletAddress]);

  const numericAmount = Number(amount);
  const insufficientFunds =
    balance !== null && !Number.isNaN(numericAmount) && numericAmount > balance;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (balance === null || balanceError || insufficientFunds) return;
    if (!Number.isNaN(numericAmount) && numericAmount > 0) {
      onPlaceBet?.(numericAmount);
    }
  };

  return (
    <div className="betting-panel">
      <h3>Place Bet</h3>
      <p className="market-id">Market: {marketId}</p>

      {!walletAddress && (
        <p className="wallet-hint">Connect a wallet to place a bet.</p>
      )}

      {walletAddress && loadingBalance && (
        <p className="balance-loading">Loading balance…</p>
      )}

      {walletAddress && balanceError && (
        <div className="balance-error" role="alert">
          <span>{balanceError} — Retry</span>
          <button type="button" onClick={() => loadBalance()}>
            Retry
          </button>
        </div>
      )}

      {walletAddress && !loadingBalance && !balanceError && balance !== null && (
        <p className="balance">Balance: {balance.toFixed(2)} XLM</p>
      )}

      <form onSubmit={handleSubmit}>
        <input
          type="number"
          min="0"
          step="0.01"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="Amount (XLM)"
          disabled={!walletAddress || loadingBalance || !!balanceError}
        />
        {insufficientFunds && (
          <p className="insufficient-funds" role="alert">
            Insufficient funds
          </p>
        )}
        <button
          type="submit"
          disabled={
            !walletAddress ||
            loadingBalance ||
            !!balanceError ||
            insufficientFunds ||
            !amount
          }
        >
          Place Bet
        </button>
      </form>
    </div>
  );
};

export default BettingPanel;
