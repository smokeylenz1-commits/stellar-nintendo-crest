import { NextRequest, NextResponse } from 'next/server';
import { Keypair, TransactionBuilder, Transaction, Networks, SorobanRpc } from '@stellar/stellar-sdk';

const RPC_URL = process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
const NETWORK_PASSPHRASE = process.env.NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;

const ALLOWED_FUNCTIONS = new Set(['place_bet', 'claim', 'register_referral']);

const DAILY_QUOTA_PER_ACCOUNT = Number(process.env.SPONSOR_DAILY_QUOTA || 10);

// In-memory quota store keyed by account address -> { date: 'YYYY-MM-DD', count: number }
const quotaStore = new Map<string, { date: string; count: number }>();

function getTodayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function getAllowedContractIds(): Set<string> {
  const ids = [
    process.env.NEXT_PUBLIC_BETTING_CONTRACT_ID,
    process.env.NEXT_PUBLIC_REFERRAL_CONTRACT_ID,
    process.env.NEXT_PUBLIC_CONTRACT_ID,
  ].filter((id): id is string => Boolean(id));
  return new Set(ids);
}

function extractInvocation(tx: Transaction): { contractId: string; functionName: string } | null {
  try {
    const op = tx.operations[0];
    if (!op || op.type !== 'invokeHostFunction') return null;
    const invokeOp = op as unknown as {
      func?: { invokeContract?: () => { contractId: () => { toString: () => string }; functionName: () => { toString: () => string } } };
    };
    const invoke = invokeOp.func?.invokeContract?.();
    if (!invoke) return null;
    return {
      contractId: invoke.contractId().toString(),
      functionName: invoke.functionName().toString(),
    };
  } catch {
    return null;
  }
}

export async function POST(req: NextRequest) {
  const sponsorSecret = process.env.SPONSOR_SECRET_KEY;
  if (!sponsorSecret) {
    return NextResponse.json({ error: 'Sponsorship is not configured' }, { status: 500 });
  }

  let body: { xdr?: string; account?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { xdr, account } = body;
  if (!xdr || !account) {
    return NextResponse.json({ error: 'Missing xdr or account' }, { status: 400 });
  }

  let tx: Transaction;
  try {
    tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE) as Transaction;
  } catch {
    return NextResponse.json({ error: 'Invalid transaction XDR' }, { status: 400 });
  }

  if (tx.operations.length !== 1) {
    return NextResponse.json({ error: 'Transaction must contain exactly one operation' }, { status: 403 });
  }

  const invocation = extractInvocation(tx);
  if (!invocation) {
    return NextResponse.json({ error: 'Only contract invocations are eligible for sponsorship' }, { status: 403 });
  }

  const allowedContracts = getAllowedContractIds();
  if (!allowedContracts.has(invocation.contractId)) {
    return NextResponse.json({ error: 'Contract is not allowlisted for sponsorship' }, { status: 403 });
  }

  if (!ALLOWED_FUNCTIONS.has(invocation.functionName)) {
    return NextResponse.json({ error: `Function '${invocation.functionName}' is not allowlisted for sponsorship` }, { status: 403 });
  }

  const today = getTodayKey();
  const entry = quotaStore.get(account);
  const count = entry && entry.date === today ? entry.count : 0;
  if (count >= DAILY_QUOTA_PER_ACCOUNT) {
    return NextResponse.json({ error: 'Daily sponsorship quota exceeded' }, { status: 429 });
  }

  try {
    const sponsorKeypair = Keypair.fromSecret(sponsorSecret);
    const server = new SorobanRpc.Server(RPC_URL);
    const sponsorAccount = await server.getAccount(sponsorKeypair.publicKey());

    const sponsoredTx = new TransactionBuilder(sponsorAccount, {
      fee: tx.fee,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(tx.operations[0])
      .setTimeout(30)
      .build();

    sponsoredTx.sign(sponsorKeypair);

    quotaStore.set(account, { date: today, count: count + 1 });

    return NextResponse.json({ xdr: sponsoredTx.toXDR() }, { status: 200 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Sponsorship failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
