"use client";

import React, { useState, useMemo, useEffect, useId } from "react";
import { FiAlertCircle } from "react-icons/fi";
import type { Market, Bet } from "@/types";
import { useWallet } from "@/hooks/useWallet";
import { useBet, type TxStage } from "@/hooks/useBet";
import { useToast } from "@/hooks/useToast";
import { calculatePayout, calculateOdds } from "@/utils/helpers";
import {
  WIN_POINTS,
  LOSE_POINTS,
  WIN_TOKENS,
  LOSE_TOKENS,
  TOTAL_FEE_BPS,
} from "@/config/network";
import TxProgress from "@/components/ui/TxProgress";
import ShareBetButton from "@/components/social/ShareBetButton";
import { finalizeMarket } from "@/services/market";

const QUICK_AMOUNTS = [1, 5, 10, 50, 100];
const SLIPPAGE_OPTIONS = [1, 5, 10] as const;

// Stellar accounts must keep a minimum balance locked (base reserve + per-entry
// reserve) that can never be spent, plus a little headroom for the network fee
// on the bet transaction itself. Betting the *entire* wallet balance traps the
// XLM transfer with "resulting balance is not within the allowed range"
// (Error(Contract, #10)). We reserve a safe buffer so the spendable amount is
// always transferable. ~1 XLM base reserve + entry reserves + fee headroom.
const RESERVE_BUFFER_XLM = 1.2;

interface BettingPanelProps {
  market: Market;
  userBet: Bet | null;
  balance: number;
  onSuccess?: () => void;
}

function stageTxStep(stage: TxStage): "building" | "signing" | "submitting" | "confirmed" | "failed" {
  if (stage === "idle" || stage === "simulating") return "building";
  return stage;
}

export default function BettingPanel({
  market,
  userBet,
  balance,
  onSuccess,
}: BettingPanelProps) {
  const { publicKey, connected, signTransaction } = useWallet();
  const { submit, result, loading, stage, error, estimatedFeeXLM, simulationWarning, reset } = useBet();
  const { showToast } = useToast();

  const [side, setSide] = useState<boolean>(userBet?.isYes ?? true);
  const [amountStr, setAmountStr] = useState("");
  const [slippagePct, setSlippagePct] = useState<number>(5);
  const [showShare, setShowShare] = useState(false);
  const [finalizing, setFinalizing] = useState(false);

  // Stable IDs for accessible label/description associations
  const sideGroupId = useId();
  const amountInputId = useId();
  const amountErrorId = useId();
  const amountHelperId = useId();
  const quickAmountsId = useId();
  const slippageId = useId();

  // Lock side if user already has a bet
  useEffect(() => {
    if (userBet) setSide(userBet.isYes);
  }, [userBet]);

  const amount = parseFloat(amountStr) || 0;
  const feeAmount = (amount * TOTAL_FEE_BPS) / 10000;
  const netAmount = amount - feeAmount;

  const nowSec = Math.floor(Date.now() / 1000);
  const isActive =
    !market.resolved &&
    !market.cancelled &&
    market.endTime > nowSec;

  const challengeEnd =
    market.proposalTimestamp !== undefined
      ? market.proposalTimestamp + (market.challengeWindowSecs ?? 86400)
      : undefined;
  const canFinalizeUncontested =
    !market.resolved &&
    !market.cancelled &&
    !market.disputed &&
    challengeEnd !== undefined &&
    nowSec >= challengeEnd;

  // Spendable = total balance minus the locked Stellar reserve + fee headroom.
  // Never let it go negative.
  const spendable = Math.max(0, balance - RESERVE_BUFFER_XLM);

  const isMinValid = amount >= 1;
  const isBalanceValid = amount <= spendable;
  const canSubmit =
    connected && isActive && isMinValid && isBalanceValid && !loading;

  // Calculate potential payout
  const { yesPercent, noPercent } = calculateOdds(
    market.totalYes,
    market.totalNo
  );

  const currentSidePct = side ? yesPercent : noPercent;
  const minAcceptableOdds = Math.max(0, Math.round((currentSidePct - slippagePct) * 100));

  const payout = useMemo(() => {
    const winningSide = side ? market.totalYes + netAmount : market.totalNo + netAmount;
    const totalPool = market.totalYes + market.totalNo + netAmount;
    const existingBet = userBet && userBet.isYes === side ? userBet.amount : 0;
    const userTotal = existingBet + netAmount;
    return calculatePayout(userTotal, winningSide, totalPool);
  }, [side, netAmount, market.totalYes, market.totalNo, userBet]);

  const profit = payout - (userBet?.isYes === side ? userBet.amount : 0) - netAmount;
  const profitPercent =
    netAmount > 0 ? ((profit / netAmount) * 100).toFixed(0) : "0";

  const handleSubmit = async () => {
    if (!canSubmit) return;
    reset();
    await submit(market.id, side, amount, minAcceptableOdds);
  };

  const handleFinalizeOutcome = async () => {
    if (!publicKey || !canFinalizeUncontested || finalizing) return;
    setFinalizing(true);
    try {
      const res = await finalizeMarket(publicKey, market.id, signTransaction);
      if (res.success) {
        showToast("Market outcome finalized!", "success");
        onSuccess?.();
      } else {
        showToast(res.error || "Failed to finalize outcome", "error");
      }
    } finally {
      setFinalizing(false);
    }
  };

  // Show share button after confirmed
  const prevStageRef = React.useRef<TxStage>("idle");
  useEffect(() => {
    if (stage === "confirmed" && prevStageRef.current !== "confirmed") {
      setShowShare(true);
      showToast(`Bet of ${amount} XLM on ${side ? "YES" : "NO"} placed!`, "success");
      onSuccess?.();
    } else if (stage === "failed" && prevStageRef.current !== "failed" && error) {
      showToast(error, "error");
    }
    prevStageRef.current = stage;
  }, [stage, error]);

  const handleSetMax = () => {
    // Max = spendable balance (keeps the locked reserve + fee headroom intact),
    // floored to whole XLM. Never negative.
    setAmountStr(Math.max(0, Math.floor(spendable)).toString());
  };

  const hasExistingBet = userBet !== null;
  const oppositeDisabled = hasExistingBet;

  const amountError = amountStr !== "" && !isMinValid
    ? "Minimum bet is 1 XLM"
    : amountStr !== "" && !isBalanceValid
      ? `Insufficient spendable balance (max ${Math.floor(spendable)} XLM)`
      : null;
  const amountDescribedBy = amountError
    ? `${amountErrorId} ${amountHelperId}`
    : amountHelperId;

  return (
    <div className="card space-y-5">
      <h3 className="font-heading font-semibold text-lg text-slate-100">
        Place Your Bet
      </h3>

      {/* Existing position */}
      {hasExistingBet && (
        <div className="px-4 py-3 rounded-xl bg-primary-600/10 border border-primary-600/20 text-sm">
          <span className="text-primary-400 font-medium">
            Your position: {userBet.amount.toFixed(2)} XLM on{" "}
            {userBet.isYes ? "YES" : "NO"}
          </span>
        </div>
      )}

      {/* YES / NO toggle */}
      <fieldset>
        <legend className="sr-only">Choose your side</legend>
        <div
          className="grid grid-cols-2 gap-3"
          role="radiogroup"
          aria-labelledby={sideGroupId}
        >
          <span id={sideGroupId} className="sr-only">
            Choose your side
          </span>
          <button
            type="button"
            role="radio"
            aria-checked={side === true}
            onClick={() => !oppositeDisabled || side === true ? setSide(true) : undefined}
            disabled={oppositeDisabled && !side}
            className={`relative py-3 rounded-xl font-semibold text-sm transition-all duration-200 ${
              side === true
                ? "bg-accent-green/20 text-accent-green border-2 border-accent-green shadow-lg shadow-accent-green/10"
                : oppositeDisabled
                  ? "bg-surface-hover text-slate-600 border border-surface-border cursor-not-allowed"
                  : "bg-surface-card text-slate-400 border border-surface-border hover:border-accent-green/50 hover:text-accent-green"
            }`}
            title={oppositeDisabled && !side ? `You already bet ${userBet!.isYes ? "YES" : "NO"} on this market` : undefined}
          >
            YES ({yesPercent}%)
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={side === false}
            onClick={() => !oppositeDisabled || side === false ? setSide(false) : undefined}
            disabled={oppositeDisabled && side}
            className={`relative py-3 rounded-xl font-semibold text-sm transition-all duration-200 ${
              side === false
                ? "bg-accent-red/20 text-accent-red border-2 border-accent-red shadow-lg shadow-accent-red/10"
                : oppositeDisabled
                  ? "bg-surface-hover text-slate-600 border border-surface-border cursor-not-allowed"
                  : "bg-surface-card text-slate-400 border border-surface-border hover:border-accent-red/50 hover:text-accent-red"
            }`}
            title={oppositeDisabled && side ? `You already bet ${userBet!.isYes ? "YES" : "NO"} on this market` : undefined}
          >
            NO ({noPercent}%)
          </button>
        </div>
      </fieldset>

      {/* Amount input */}
      <div className="space-y-2">
        <label htmlFor={amountInputId} className="block text-sm font-medium text-slate-300">
          Amount (XLM)
        </label>
        <div className="relative">
          <input
            id={amountInputId}
            type="number"
            inputMode="decimal"
            min={1}
            step="0.01"
            value={amountStr}
            onChange={(e) => setAmountStr(e.target.value)}
            placeholder="Enter amount"
            aria-invalid={amountError ? true : undefined}
            aria-describedby={amountDescribedBy}
            className="input-field pr-16"
          />
          <button
            type="button"
            onClick={handleSetMax}
            className="absolute right-2 top-1/2 -translate-y-1/2 text-xs font-semibold text-primary-400 hover:text-primary-300"
          >
            MAX
          </button>
        </div>
        <p id={amountHelperId} className="text-xs text-slate-500">
          Spendable: {spendable.toFixed(2)} XLM
        </p>
        {amountError && (
          <p
            id={amountErrorId}
            role="alert"
            className="flex items-center gap-1 text-xs text-accent-red"
          >
            <FiAlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
            {amountError}
          </p>
        )}
      </div>

      {/* Quick amounts */}
      <div
        className="flex flex-wrap gap-2"
        role="group"
        aria-labelledby={quickAmountsId}
      >
        <span id={quickAmountsId} className="sr-only">
          Quick bet amounts
        </span>
        {QUICK_AMOUNTS.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => setAmountStr(q.toString())}
            aria-pressed={amount === q}
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-surface-card border border-surface-border text-slate-300 hover:border-primary-500/50 hover:text-primary-400 transition-colors"
          >
            {q} XLM
          </button>
        ))}
      </div>

      {/* Slippage */}
      <div className="space-y-2">
        <label htmlFor={slippageId} className="block text-sm font-medium text-slate-300">
          Slippage tolerance
        </label>
        <select
          id={slippageId}
          value={slippagePct}
          onChange={(e) => setSlippagePct(Number(e.target.value))}
          className="input-field"
        >
          {SLIPPAGE_OPTIONS.map((opt) => (
            <option key={opt} value={opt}>
              {opt}%
            </option>
          ))}
        </select>
      </div>

      {/* Payout preview */}
      {netAmount > 0 && (
        <div className="px-4 py-3 rounded-xl bg-surface-card border border-surface-border space-y-1 text-sm">
          <div className="flex justify-between text-slate-400">
            <span>Potential payout</span>
            <span className="text-slate-100 font-semibold">
              {payout.toFixed(2)} XLM
            </span>
          </div>
          <div className="flex justify-between text-slate-400">
            <span>Potential profit</span>
            <span className={profit >= 0 ? "text-accent-green" : "text-accent-red"}>
              {profit >= 0 ? "+" : ""}
              {profit.toFixed(2)} XLM ({profitPercent}%)
            </span>
          </div>
        </div>
      )}

      {/* Submit */}
      <button
        type="button"
        onClick={handleSubmit}
        disabled={!canSubmit}
        className="btn-primary w-full"
      >
        {loading ? "Placing bet..." : `Bet ${side ? "YES" : "NO"}`}
      </button>

      {error && (
        <p role="alert" className="flex items-center gap-1 text-xs text-accent-red">
          <FiAlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
          {error}
        </p>
      )}

      {simulationWarning && (
        <p role="alert" className="text-xs text-amber-400">
          {simulationWarning}
        </p>
      )}

      {loading && (
        <TxProgress step={stageTxStep(stage)} feeXLM={estimatedFeeXLM} />
      )}

      {canFinalizeUncontested && (
        <button
          type="button"
          onClick={handleFinalizeOutcome}
          disabled={finalizing}
          className="btn-secondary w-full"
        >
          {finalizing ? "Finalizing..." : "Finalize Outcome"}
        </button>
      )}

      {showShare && result && (
        <ShareBetButton
          marketId={market.id}
          side={side}
          amount={amount}
        />
      )}
    </div>
  );
}
