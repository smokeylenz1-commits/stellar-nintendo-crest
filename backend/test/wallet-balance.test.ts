import { describe, expect, it, vi } from 'vitest';
import { checkTreasury } from '../src/oracle/wallet-balance';
import type { TreasuryMonitorDeps } from '../src/oracle/types';

function makeDeps(overrides: Partial<TreasuryMonitorDeps> = {}): TreasuryMonitorDeps {
  return {
    bondCapacityXlm: vi.fn().mockResolvedValue(100),
    requiredBondXlm: vi.fn().mockReturnValue(50),
    publishMetrics: vi.fn(),
    alertHighPriority: vi.fn(),
    replenish: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('checkTreasury', () => {
  it('reports ok when available XLM meets required bond', async () => {
    const deps = makeDeps();
    const result = await checkTreasury(deps);

    expect(deps.requiredBondXlm).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ availableXlm: 100, requiredBond: 50, status: 'ok' });
    expect(deps.publishMetrics).toHaveBeenCalledWith({
      availableXlm: 100,
      requiredBond: 50,
      status: 'ok',
    });
    expect(deps.alertHighPriority).not.toHaveBeenCalled();
    expect(deps.replenish).not.toHaveBeenCalled();
  });

  it('alerts on low-relayer capacity', async () => {
    const deps = makeDeps({
      bondCapacityXlm: vi.fn().mockResolvedValue(40),
      requiredBondXlm: vi.fn().mockReturnValue(50),
    });
    const result = await checkTreasury(deps);

    expect(result.status).toBe('low-relayer');
    expect(deps.alertHighPriority).toHaveBeenCalledTimes(1);
    expect(deps.replenish).not.toHaveBeenCalled();
  });

  it('alerts and replenishes when bond capacity is depleted', async () => {
    const deps = makeDeps({
      bondCapacityXlm: vi.fn().mockResolvedValue(10),
      requiredBondXlm: vi.fn().mockReturnValue(50),
    });
    const result = await checkTreasury(deps);

    expect(result.status).toBe('depleted-bond');
    expect(deps.alertHighPriority).toHaveBeenCalledTimes(1);
    expect(deps.replenish).toHaveBeenCalledTimes(1);
  });

  it('rejects NaN or negative balances from RPC', async () => {
    const deps = makeDeps({
      bondCapacityXlm: vi.fn().mockResolvedValue(Number.NaN),
    });

    await expect(checkTreasury(deps)).rejects.toThrow(/Invalid bond capacity balance/);
  });
});
